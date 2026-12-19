//! Only the runner may commit a native decision. Neither the socket token nor
//! any field supplied by a webview is evidence of human confirmation.
use crate::{native_sessions::{self,Binding},orchestration_store as store};
use serde_json::Value;
use anyhow::{Context,Result,ensure};
use rusqlite::Connection;
use std::{collections::{HashMap,HashSet},ffi::CString,fs::File,os::unix::{ffi::OsStrExt,fs::MetadataExt,io::{AsRawFd,FromRawFd}},path::{Path,Component}};

pub type Identity = (i64,i64);

/// Pinned through both Codex spawns and initial turn admission.
pub struct Directory {
    file:File,
    root_path:std::path::PathBuf,
    root_identity:Identity,
}

impl Directory {
    pub fn open(root:&Path, requested:&Path)->Result<Self>{
        ensure!(root.is_absolute() && root.canonicalize()? == root,"Carpeta original no canónica");
        let mut root_dir=Self{file:File::open("/")?,root_path:root.into(),root_identity:(0,0)}.descend(root.components().skip(1),None)?;
        root_dir.root_identity=root_dir.identity()?;
        root_dir.beneath(root,requested)
    }

    fn beneath(self,root:&Path,requested:&Path)->Result<Self>{
        let relative=if requested.is_absolute(){requested.strip_prefix(root).context("Fuera de la carpeta autorizada")?}else{requested};
        self.descend(relative.components(),None)
    }

    fn descend<'a>(self,parts:impl Iterator<Item=Component<'a>>,mut watch:Option<&mut RenameWatch>)->Result<Self>{
        let mut dir=self.file;
        for part in parts {
            let name=match part {
                Component::CurDir=>continue,
                Component::Normal(n)=>CString::new(n.as_bytes())?,
                _=>anyhow::bail!("Ruta no permitida")
            };
            // SAFETY: both arguments live across openat. A successful call
            // returns a fresh owned fd, even if the path is replaced later.
            let fd=unsafe{libc::openat(dir.as_raw_fd(),name.as_ptr(),libc::O_DIRECTORY|libc::O_NOFOLLOW|libc::O_CLOEXEC|libc::O_RDONLY)};
            if fd<0 {return Err(std::io::Error::last_os_error().into());}
            dir=unsafe{File::from_raw_fd(fd)};
            if let Some(w)=watch.as_mut(){w.add(&dir)?;}
        }
        Ok(Self{file:dir,..self})
    }
    pub fn root(&self)->(&Path,Identity){(&self.root_path,self.root_identity)}

    pub fn check(&self,cwd:&Path)->Result<()>{
        let current=Self::open(&self.root_path,cwd)?;
        ensure!(current.root_identity==self.root_identity,"Cambió la raíz autorizada");
        ensure!(current.identity()?==self.identity()?,"Cambió la carpeta de la hija");
        Ok(())
    }

    pub fn watch(&self,cwd:&Path)->Result<RenameWatch>{
        let mut watch=RenameWatch::new()?;
        let root=Self{file:File::open("/")?,root_path:self.root_path.clone(),root_identity:self.root_identity}
            .descend(self.root_path.components().skip(1),Some(&mut watch))?;
        ensure!(root.identity()?==self.root_identity,"Cambió la raíz autorizada");
        let relative=cwd.strip_prefix(&self.root_path).context("Fuera de la raíz autorizada")?;
        let target=root.descend(relative.components(),Some(&mut watch))?;
        ensure!(target.identity()?==self.identity()?,"Cambió la carpeta de la hija");
        Ok(watch)
    }

    pub fn check_provider(&self,pid:u32,cwd:&Path)->Result<()>{
        self.check(cwd)?;
        #[cfg(target_os="macos")]
        {
            // The kernel reports the vnode of the live process cwd, independently
            // of any path or environment echoed by the provider.
            let mut info:libc::proc_vnodepathinfo=unsafe{std::mem::zeroed()};
            let size=std::mem::size_of_val(&info) as i32;
            ensure!(pid>1 && unsafe{libc::proc_pidinfo(pid as i32,libc::PROC_PIDVNODEPATHINFO,0,
                (&mut info as *mut libc::proc_vnodepathinfo).cast(),size)}==size,"No se pudo comprobar el cwd de Codex");
            let stat=info.pvi_cdir.vip_vi.vi_stat;
            ensure!((stat.vst_dev as i64,stat.vst_ino as i64)==self.identity()?,"Codex cambió de carpeta");
            Ok(())
        }
        #[cfg(not(target_os="macos"))]
        anyhow::bail!("No se puede comprobar el cwd del proveedor {pid}")
    }

    pub fn pin(&self,command:&mut std::process::Command)->Result<()>{
        use std::os::unix::process::CommandExt;
        let fd=self.file.try_clone()?;
        // The closure owns the CLOEXEC fd. Only async-signal-safe work after fork.
        unsafe {command.pre_exec(move||{
            if libc::fchdir(fd.as_raw_fd())<0 {return Err(std::io::Error::last_os_error())}
            Ok(())
        });}
        Ok(())
    }
    pub fn identity(&self)->Result<(i64,i64)>{
        let m=self.file.metadata()?;
        Ok((m.dev() as i64,m.ino() as i64))
    }
}

// Keep the watched fds open until the RPC finishes. A rename followed by
// restoration is invisible to two stat calls but leaves a pending vnode event.
pub struct RenameWatch {
    #[cfg(target_os="macos")]
    queue:File,
    files:Vec<File>,
}
impl RenameWatch {
    #[cfg(target_os="macos")]
    fn new()->Result<Self>{
        let fd=unsafe{libc::kqueue()};
        if fd<0{return Err(std::io::Error::last_os_error().into())}
        let queue=unsafe{File::from_raw_fd(fd)};
        ensure!(unsafe{libc::fcntl(fd,libc::F_SETFD,libc::FD_CLOEXEC)}==0,"No se pudo aislar kqueue");
        Ok(Self{queue,files:Vec::new()})
    }
    #[cfg(not(target_os="macos"))]
    fn new()->Result<Self>{anyhow::bail!("Sin vigilancia de carpetas")}
    fn add(&mut self,dir:&File)->Result<()>{
        let file=dir.try_clone()?;
        #[cfg(target_os="macos")]
        {
            let event=libc::kevent{ident:file.as_raw_fd() as _,filter:libc::EVFILT_VNODE,
                flags:libc::EV_ADD,fflags:libc::NOTE_RENAME|libc::NOTE_DELETE|libc::NOTE_REVOKE,
                data:0,udata:std::ptr::null_mut()};
            ensure!(unsafe{libc::kevent(self.queue.as_raw_fd(),&event,1,std::ptr::null_mut(),0,std::ptr::null())}==0,"No se pudo vigilar la carpeta");
        }
        self.files.push(file);
        Ok(())
    }
    pub fn check(&self)->Result<()>{
        #[cfg(target_os="macos")]
        {
            let timeout=libc::timespec{tv_sec:0,tv_nsec:0};
            let mut event=std::mem::MaybeUninit::uninit();
            ensure!(unsafe{libc::kevent(self.queue.as_raw_fd(),std::ptr::null(),0,event.as_mut_ptr(),1,&timeout)}==0,"Cambió la ruta durante la apertura del hilo");
        }
        Ok(())
    }
}

// Scoped to a runner generation. Never acquire DB, authority or lifecycle
// locks while holding this state. Status can read it even on a cache hit.
#[derive(Default)]
pub struct Admissions {
    bindings: HashMap<String,Binding>,
    children: HashMap<String,Value>,
    history: Vec<Value>,
    links: Vec<Value>,
    pub revision: u64,
}

impl Admissions {
    // Observe external edits without trusting persisted epochs as a clock.
    pub fn observe(&mut self,db:&Connection)->Result<()>{
        let history=store::history(db)?;
        let links=store::links(db)?;
        if history!=self.history || links!=self.links {
            self.revision+=1;
            self.history=history;
            self.links=links;
        }
        Ok(())
    }

    fn binding(&self,profile:&Path,id:&str)->Result<Option<Binding>>{
        match self.bindings.get(id) {
            Some(binding)=>Ok(Some(binding.clone())),
            None=>native_sessions::load(profile,id),
        }
    }

    pub fn tree(&mut self,db:&Connection,profile:&Path)->Result<(Vec<Value>,Vec<Value>,u64)>{
        self.observe(db)?;
        let mut roots=self.history.clone();
        let mut children=self.links.clone();
        inherit_native(db,profile,&mut roots,false,self)?;
        inherit_native(db,profile,&mut children,true,self)?;
        for pinned in self.children.values() {
            if let Some(row)=children.iter_mut().find(|row|row["id"]==pinned["id"]) {
                *row=pinned.clone();
            } else {
                children.push(pinned.clone());
            }
        }
        Ok((roots,children,self.revision))
    }

    // Called before spawn. Pin the exact reservation passed to the CLI and
    // its entire chain, including sources from an earlier runner generation.
    pub fn admit(&mut self,db:&Connection,profile:&Path,id:&str,binding:Option<&Binding>)->Result<()>{
        if let Some(first)=binding {
            let mut key=id.to_owned();
            let mut seen=HashSet::new();
            let mut chain=Vec::new();
            loop {
                ensure!(seen.insert(key.clone()),"Ciclo de reanudación");
                let current=native_sessions::load(profile,&key)?.context("Falta la reserva nativa")?;
                ensure!(current.provider==first.provider && current.conversation_id.eq_ignore_ascii_case(&first.conversation_id)
                    && (key!=id || &current==first) && self.bindings.get(&key).is_none_or(|old|old==&current),
                    "Cambió la identidad nativa");
                let next=current.resumed_from.clone();
                chain.push((key,current));
                let Some(source)=next else {break};
                key=source;
            }
            self.bindings.extend(chain);
        }
        let mut rows=store::links(db)?;
        if binding.is_some(){inherit_native(db,profile,&mut rows,true,self)?;}
        if let Some(child)=rows.into_iter().find(|row|row["id"]==id) {
            if let Some(previous)=self.children.get(id) {
                ensure!(previous==&child,"Cambió el parentesco de la sesión");
            } else {
                self.children.insert(id.to_owned(),child);
                self.revision+=1;
            }
        }
        Ok(())
    }

    pub fn verify(&self,profile:&Path,id:&str,claude:bool)->Result<()>{
        ensure!(!self.children.contains_key(id),"Una hija no puede orquestar");
        if claude {
            let mut key=id;
            loop {
                let expected=self.bindings.get(key).context("Falta la identidad admitida")?;
                ensure!(native_sessions::load(profile,key)?.as_ref()==Some(expected),"Cambió la identidad nativa");
                let Some(source)=expected.resumed_from.as_deref() else {break};
                key=source;
            }
        }
        Ok(())
    }
}

pub fn children(db:&Connection,profile:&Path)->Result<Vec<Value>> {
    let mut rows=store::links(db)?;
    inherit_native(db,profile,&mut rows,true,&Admissions::default())?;
    Ok(rows)
}

// A resumed root inherits only a hint. An explicit decision for its local ID
// takes precedence. Children always inherit the restriction, even after revoke.
fn inherit_native(db:&Connection,profile:&Path,rows:&mut Vec<serde_json::Value>,child:bool,admitted:&Admissions)->Result<()> {
    if rows.is_empty(){return Ok(())}
    let mut direct=HashMap::new();
    let mut conversations=HashMap::new();
    for row in rows.iter() {
        let id=row["id"].as_str().unwrap();
        direct.insert(id.to_owned(),row.clone());
        if let Some(binding)=admitted.binding(profile,id)? {
            conversations.insert(binding.conversation_id.to_ascii_lowercase(),row.clone());
        }
    }
    let mut unrelated=HashSet::new();
    let mut stmt=db.prepare("SELECT id,cwd FROM sessions WHERE kind='claude' ORDER BY rowid")?;
    for pair in stmt.query_map([],|r|Ok((r.get::<_,String>(0)?,r.get::<_,Option<String>>(1)?)))? {
        let (id,cwd)=pair?;
        if direct.contains_key(&id){continue}
        let mut cursor=id.clone();
        let mut seen=HashSet::new();
        loop {
            if unrelated.contains(&cursor) {break}
            ensure!(seen.insert(cursor.clone()),"Ciclo de reanudación");
            let Some(binding)=admitted.binding(profile,&cursor)? else {break};
            let source=binding.resumed_from;
            if let Some(parent)=source.as_ref().and_then(|s|direct.get(s))
                .or_else(||conversations.get(&binding.conversation_id.to_ascii_lowercase())) {
                if !child && parent["requiresConfirmation"]!=true {break}
                let mut alias=parent.clone();
                alias["id"]=serde_json::json!(id);
                alias[if child {"canonicalCwd"} else {"rootCwd"}]=serde_json::json!(cwd);
                direct.insert(id.clone(),alias.clone());
                rows.push(alias);
                break
            }
            let Some(next)=source else {break};
            cursor=next;
        }
        if !direct.contains_key(&id) {unrelated.extend(seen);}
    }
    Ok(())
}

#[derive(Clone,PartialEq,Eq)]
pub struct Decision {
    id:String, provider:String, cwd:String, max:usize, identity:(i64,i64)
}
impl Decision {
    pub fn prepare(db:&Connection,profile:&Path,id:&str,max:usize,limit:usize)->Result<(Self,Directory)>{
        // A persisted link is sufficient to deny, before any native profile I/O.
        let mut links=store::links(db)?;
        let direct=links.len();
        ensure!(!links.iter().any(|c|c["id"]==id),"Una hija no puede orquestar");
        inherit_native(db,profile,&mut links,true,&Admissions::default())?;
        ensure!(!links[direct..].iter().any(|c|c["id"]==id),"Una hija no puede orquestar");
        ensure!(max>0 && max<limit && limit<=8,"La cuota debe dejar una plaza para el padre");
        let (provider,cwd):(String,String)=db.query_row("SELECT kind,cwd FROM sessions WHERE id=? AND status='running' AND kind IN ('claude','codex')",[id],|r|Ok((r.get(0)?,r.get(1)?))).context("Se necesita una sesión de agente activa")?;
        ensure!(!cwd.chars().any(|c|c.is_control() || matches!(c,'\u{202a}'..='\u{202e}'|'\u{2066}'..='\u{2069}'|'\u{2028}'|'\u{2029}')),"Carpeta no representable");
        let dir=Directory::open(Path::new(&cwd),Path::new("."))?;
        Ok((Self{id:id.into(),provider,cwd,max,identity:dir.identity()?},dir))
    }

    pub fn confirm(self, #[cfg(test)] dialog:&dyn Fn(&str)->Result<(bool,std::time::Duration)>)->Result<Confirmed>{
        let message=format!("Sesión {}\nProveedor {}\nPuede enviar instrucciones y leer resultados declarados.\nMáximo de hijas {}\nCarpeta y subcarpetas\n{}",self.id,self.provider,self.max,self.cwd);
        #[cfg(not(test))]
        let start=std::time::Instant::now();
        #[cfg(test)]
        let (accepted,elapsed)=dialog(&message)?;
        #[cfg(not(test))]
        let (accepted,elapsed)=(native_confirmation(&message),start.elapsed());
        ensure!(accepted && elapsed.as_secs()<45,"Autorización cancelada");
        Ok(Confirmed(self))
    }
}

pub struct Confirmed(Decision);
impl Confirmed {
    pub fn record(&self,db:&Connection,profile:&Path,limit:usize)->Result<()>{
        let d=&self.0;
        let (current,_dir)=Decision::prepare(db,profile,&d.id,d.max,limit)?;
        ensure!(*d==current,"Cambió la autorización o la carpeta");
        store::grant(db,&d.id,&d.cwd,d.max,d.identity)
    }
}

// Only this runner owns the epochs. SQLite cannot mint, restore or widen a grant.
#[derive(Default)]
pub struct Authority {
    pub expirations:u64,
    epochs:HashMap<String,u64>,
    active:HashMap<String,ProcessGrant>,
}

#[derive(Clone,PartialEq,Eq)]
pub struct ProcessGrant {
    decision:Decision,
    generation:String,
    epoch:u64,
}

impl Authority {
    pub fn sessions(&self)->impl Iterator<Item=&str> { self.active.keys().map(String::as_str) }

    pub fn epoch(&self,id:&str)->u64 { self.epochs.get(id).copied().unwrap_or_default() }

    pub fn is_active(&self,id:&str)->bool { self.active.contains_key(id) }

    /// Drops an active grant that no longer matches the session as observed now
    /// (gone, or another generation). Touches nothing without an active grant,
    /// so a pending confirmation is not cancelled by a mere observation.
    pub fn drop_stale(&mut self,id:&str,observed:Option<&str>)->bool {
        let stale=self.active.get(id).is_some_and(|g|observed!=Some(g.generation.as_str()));
        stale && self.revoke(id)
    }

    pub fn revoke(&mut self,id:&str)->bool {
        *self.epochs.entry(id.into()).or_default()+=1;
        self.active.remove(id).is_some()
    }

    pub fn publish(&mut self,confirmed:Confirmed,generation:&str){
        let decision=confirmed.0;
        let id=decision.id.clone();
        self.revoke(&id);
        let epoch=self.epoch(&id);
        self.active.insert(id,ProcessGrant{decision,generation:generation.into(),epoch});
    }

    pub fn active_limit(&self,parent:&str)->Option<usize>{
        self.active.get(parent).map(|g|g.decision.max)
    }

    pub fn current(&self,id:&str,generation:&str)->Result<&ProcessGrant>{
        self.active.get(id).filter(|g|g.generation==generation && g.epoch==self.epoch(id))
            .context("Autorización caducada")
    }
}

impl ProcessGrant {
    pub fn scope(&self)->(&str,&str,usize){
        (&self.decision.provider,&self.decision.cwd,self.decision.max)
    }

    /// Borrow from Authority::current under admission and live custody.
    pub fn directory(&self,db:&Connection,profile:&Path,requested:&Path,limit:usize)->Result<Directory>{
        let d=&self.decision;
        let (current,root)=Decision::prepare(db,profile,&d.id,d.max,limit)?;
        ensure!(*d==current,"Cambió la carpeta autorizada");
        check_quota(db,profile,&d.id,d.max,limit)?;
        root.beneath(Path::new(&d.cwd),requested)
    }

    pub fn check_directory(&self,dir:&Directory,cwd:&Path)->Result<()>{
        ensure!(dir.root()==(Path::new(&self.decision.cwd),self.decision.identity),"Cambió la raíz autorizada");
        dir.check(cwd)
    }
}

pub fn resume_directory(db:&Connection,profile:&Path,id:&str,cwd:&Path,limit:usize,active_limit:Option<usize>)->Result<Directory>{
    let (parent,max,root,root_id,target):(String,u32,String,Identity,Identity)=db.query_row(
        "SELECT l.parent_id,g.max_children,a.root_cwd,a.root_dev,a.root_ino,a.cwd_dev,a.cwd_ino
         FROM orchestration_links l JOIN orchestration_grants g ON g.session_id=l.parent_id
         JOIN orchestration_launches a ON a.child_id=l.child_id AND a.parent_id=l.parent_id
         WHERE l.child_id=? AND l.canonical_cwd=? AND l.provider='codex'",
        rusqlite::params![id,cwd.to_str()],|r|Ok((r.get(0)?,r.get(1)?,r.get(2)?,(r.get(3)?,r.get(4)?),(r.get(5)?,r.get(6)?))))
        .context("Falta la identidad original de la hija")?;
    // A persisted edit must never widen the live parent's confirmed quota.
    let quota=active_limit.unwrap_or(max as usize).min(max as usize);
    check_quota(db,profile,&parent,quota,limit)?;
    let dir=Directory::open(Path::new(&root),cwd).context("No se pudo verificar la carpeta original de la hija")?;
    ensure!(dir.root().1==root_id && dir.identity()?==target,"Cambió la raíz o la carpeta original de la hija");
    Ok(dir)
}

fn check_quota(db:&Connection,profile:&Path,parent:&str,max:usize,limit:usize)->Result<()>{
        let live=db.prepare("SELECT id FROM sessions WHERE status NOT IN ('exited','stopped','failed','interrupted','released')")?
            .query_map([],|r|r.get::<_,String>(0))?.collect::<rusqlite::Result<HashSet<_>>>()?;
        let mut occupied=live.len();
        let mut count=0;
        for row in children(db,profile)? {
            let id=row["id"].as_str().unwrap();
            if !live.contains(id) {
                if db.query_row("SELECT EXISTS(SELECT 1 FROM sessions WHERE id=?)",[id],|r|r.get::<_,bool>(0))? {continue}
                occupied+=1;
            }
            if row["parentId"]==parent {count+=1;}
        }
        ensure!(occupied<limit && count<max,"Cuota agotada");
        Ok(())
}

#[cfg(all(not(test),not(target_os="macos")))]
fn native_confirmation(_: &str) -> bool { false }

/// Synchronous system dialog. Only the alternate button grants authority.
/// Default, escape, timeout, no GUI and API failures all deny.
#[cfg(all(not(test),target_os="macos"))]
fn native_confirmation(message: &str) -> bool {
    use std::{ffi::c_void, ptr::null};
    type Ref = *const c_void;
    #[link(name="CoreFoundation",kind="framework")]
    unsafe extern "C" {
        fn CFStringCreateWithBytes(allocator:Ref, bytes:*const u8, length:isize, encoding:u32, external:u8)->Ref;
        fn CFRelease(value:Ref);
        fn CFUserNotificationDisplayAlert(timeout:f64, flags:usize, icon:Ref, sound:Ref,
            localization:Ref, header:Ref, message:Ref, default:Ref, alternate:Ref, other:Ref,
            response:*mut usize)->i32;
    }
    const UTF8:u32=0x08000100;
    const CAUTION:usize=2;
    const ALTERNATE:usize=1;
    let mut response=usize::MAX;
    // SAFETY: all byte slices are valid for the duration of creation. The
    // four retained strings outlive the synchronous call and are released once.
    unsafe {
        let strings=["Jauría · ¿Autorizar como orquestadora?",message,"Cancelar","Autorizar"]
            .map(|s|CFStringCreateWithBytes(null(),s.as_ptr(),s.len() as isize,UTF8,0));
        let accepted=strings.iter().all(|s|!s.is_null())
            && CFUserNotificationDisplayAlert(45.0,CAUTION,null(),null(),null(),
                strings[0],strings[1],strings[2],strings[3],null(),&mut response)==0
            && response==ALTERNATE;
        for value in strings { if !value.is_null(){ CFRelease(value); } }
        accepted
    }
}
