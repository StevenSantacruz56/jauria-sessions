//! Only the runner may commit a native decision. Neither the socket token nor
//! any field supplied by a webview is evidence of human confirmation.
use crate::orchestration_store as store;
use anyhow::{Context,Result,ensure};
use rusqlite::Connection;
use std::{ffi::CString,fs::File,os::unix::{ffi::OsStrExt,fs::MetadataExt,io::{AsRawFd,FromRawFd}},path::{Path,Component}};

/// Keep the descriptor alive through admission. A future launcher must use
/// fchdir on this descriptor in the child, never reopen the displayed path.
pub struct Directory(File);
impl Directory {
    pub fn open(root:&Path, requested:&Path)->Result<Self>{
        ensure!(root.is_absolute() && root.canonicalize()? == root,"Carpeta original no canónica");
        let root_dir=Self(File::open("/")?).descend(root.components().skip(1))?;
        root_dir.beneath(root,requested)
    }

    fn beneath(self,root:&Path,requested:&Path)->Result<Self>{
        let relative=if requested.is_absolute(){requested.strip_prefix(root).context("Fuera de la carpeta autorizada")?}else{requested};
        self.descend(relative.components())
    }

    fn descend<'a>(self,parts:impl Iterator<Item=Component<'a>>)->Result<Self>{
        let mut dir=self.0;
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
        }
        Ok(Self(dir))
    }
    pub fn identity(&self)->Result<(i64,i64)>{
        let m=self.0.metadata()?;
        Ok((m.dev() as i64,m.ino() as i64))
    }
}

#[derive(PartialEq,Eq)]
pub struct Decision {
    id:String, provider:String, cwd:String, max:usize, epoch:i64, identity:(i64,i64)
}
impl Decision {
    pub fn prepare(db:&Connection,id:&str,max:usize,limit:usize)->Result<(Self,Directory)>{
        ensure!(max>0 && max<limit && limit<=8,"La cuota debe dejar una plaza para el padre");
        ensure!(!store::is_child(db,id)?,"Una hija no puede orquestar");
        let (provider,cwd):(String,String)=db.query_row("SELECT kind,cwd FROM sessions WHERE id=? AND status='running' AND kind IN ('claude','codex')",[id],|r|Ok((r.get(0)?,r.get(1)?))).context("Se necesita una sesión de agente activa")?;
        ensure!(!cwd.chars().any(|c|c.is_control() || matches!(c,'\u{202a}'..='\u{202e}'|'\u{2066}'..='\u{2069}'|'\u{2028}'|'\u{2029}')),"Carpeta no representable");
        let dir=Directory::open(Path::new(&cwd),Path::new("."))?;
        Ok((Self{id:id.into(),provider,cwd,max,epoch:store::epoch(db,id)?,identity:dir.identity()?},dir))
    }

    pub fn confirm(self)->Result<Confirmed>{
        let message=format!("Sesión {}\nProveedor {}\nMáximo de hijas {}\nCarpeta y subcarpetas\n{}",self.id,self.provider,self.max,self.cwd);
        ensure!(native_confirmation(&message),"Autorización cancelada");
        Ok(Confirmed(self))
    }

    #[cfg(test)]
    pub fn confirmed_for_test(self)->Confirmed { Confirmed(self) }
}

// The socket handler cannot commit a prepared decision without passing through
// the native dialog. There is no serializable representation of this proof.
pub struct Confirmed(Decision);
impl Confirmed {
    pub fn commit(self,db:&Connection,limit:usize)->Result<()>{
        let decision=self.0;
        let (current,_dir)=Decision::prepare(db,&decision.id,decision.max,limit)?;
        ensure!(decision==current,"Cambió la autorización o la carpeta");
        store::grant(db,&decision.id,&decision.cwd,decision.max,decision.identity)
    }
}

/// Opaque in-process authority only. No wire representation or agent-facing
/// issuer in v1. Mint on demand for the current process, never from RPC claims.
#[derive(PartialEq, Eq)]
pub struct ProcessGrant {
    id: String,
    runner: String,
    process: Option<i64>,
    epoch: i64,
    root: String,
    identity: (i64,i64),
}

impl ProcessGrant {
    pub fn current(db:&Connection, runner:&str, id:&str)->Result<Self> {
        ensure!(!store::is_child(db,id)?, "Una hija no puede orquestar");
        Ok(db.query_row("SELECT g.epoch,g.root_cwd,g.root_dev,g.root_ino,c.generation
            FROM orchestration_grants g JOIN sessions s ON s.id=g.session_id
            LEFT JOIN codex_sessions c ON c.session_id=s.id
            WHERE g.enabled=1 AND s.id=? AND s.status='running'
            AND s.kind IN ('codex','claude') AND s.cwd=g.root_cwd", [id], |r|Ok(Self{
                id:id.into(),runner:runner.into(),epoch:r.get(0)?,root:r.get(1)?,
                identity:(r.get(2)?,r.get(3)?),process:r.get(4)?
            }))?)
    }

    /// Call under the admission gate immediately before consuming the grant.
    /// Only the pinned descriptor may be used, including after a path swap.
    #[allow(dead_code)] // No launch channel until v2.
    pub fn directory(&self,db:&Connection,runner:&str,requested:&Path,limit:usize)->Result<Directory>{
        ensure!(*self==Self::current(db,runner,&self.id)?,"Autorización caducada");
        let (max,children,occupied):(i64,i64,i64)=db.query_row(
            "WITH live AS (SELECT id FROM sessions WHERE status NOT IN ('exited','stopped','failed','interrupted','released')),
             active AS (SELECT parent_id FROM orchestration_links l LEFT JOIN sessions s ON s.id=l.child_id
                WHERE s.id IS NULL OR s.id IN live)
             SELECT max_children,(SELECT count(*) FROM active WHERE parent_id=?1),
             (SELECT count(*) FROM live)+(SELECT count(*) FROM orchestration_links WHERE child_id NOT IN (SELECT id FROM sessions))
             FROM orchestration_grants WHERE session_id=?1",[&self.id],|r|Ok((r.get(0)?,r.get(1)?,r.get(2)?)))?;
        ensure!((1..=8).contains(&limit) && occupied<limit as i64 && children<max,"Cuota agotada");
        let path=Path::new(&self.root);
        let root=Directory::open(path,Path::new("."))?;
        ensure!(root.identity()?==self.identity,"Cambió la carpeta autorizada");
        root.beneath(path,requested)
    }
}

#[cfg(not(target_os="macos"))]
fn native_confirmation(_: &str) -> bool { false }

/// Synchronous system dialog. Only the alternate button grants authority.
/// Default, escape, timeout, no GUI and API failures all deny.
#[cfg(target_os="macos")]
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
