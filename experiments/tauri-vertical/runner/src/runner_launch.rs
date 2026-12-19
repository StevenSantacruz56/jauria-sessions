use super::*;
use crate::{orchestration::{Directory,ProcessGrant},orchestration_store as store,
    native_sessions::new_uuid,orchestration_mcp_config::Channel,codex_runtime::{Control,Intent}};
use sha2::{Digest,Sha256};
use rusqlite::params;

#[derive(Clone,PartialEq,Eq)]
pub(super) struct Scope{pub parent:String,pub generation:String,pub epoch:u64}

pub(crate) struct Initial{
    owner:std::sync::Weak<Runner>, pub(super) scope:Scope,
    pub directory:Directory, cwd:PathBuf,
    key:String,digest:String,operation:String, command:Value,
}

impl Initial {
    pub(super) fn parent(&self) -> &str{&self.scope.parent}
    pub(super) fn insert(&self,session:&Value) -> Result<Value> {
        let runner=self.owner.upgrade().context("Runner cerrado")?;
        runner.authorized(&self.scope,|grant,_|{
                let mut db=runner.db.lock().unwrap();
                let current=grant.directory(&db.0,&runner.data_dir,&self.cwd,runner.settings.limit())?;
                ensure!(current.root()==self.directory.root() && current.identity()?==self.directory.identity()?,"Cambió la carpeta");
                db.insert_reserved(session,true,false,|tx|self.reserve(tx))
            })
    }

    fn reserve(&self,db:&rusqlite::Connection) -> Result<()> {
        let id=self.command["sessionId"].as_str().unwrap();
        db.execute("INSERT INTO orchestration_links VALUES(?1,?2,?2,'codex',?3,unixepoch())",params![id,self.scope.parent,self.cwd.to_str()])?;
        let (root,(rd,ri))=self.directory.root();
        let (cd,ci)=self.directory.identity()?;
        db.execute("INSERT INTO orchestration_launches VALUES(?,?,?,?,?,1,?,?,?,'reserved',unixepoch(),unixepoch(),?,?,?,?,?)",
            params![self.operation,self.scope.parent,self.key,self.digest,id,self.command["commandId"].as_str(),self.command["turnId"].as_str(),self.command["attemptId"].as_str(),root.to_str(),rd,ri,cd,ci])?;
        Ok(())
    }

    // Called under the same admission lock as dialog publication and revocation.
    pub fn check(&self) -> Result<()> {
        let runner=self.owner.upgrade().context("Runner cerrado")?;
        runner.authorized(&self.scope,|grant,_|{
                grant.check_directory(&self.directory,&self.cwd)
            })
    }

    // Synchronously use the actor's regular Start path before exposing ready.
    // Keep admission and recheck custody immediately before the native write.
    pub fn submit(self,control:&Control,send:impl FnOnce(Intent) -> Result<()>) -> Result<()> {
        let runner=self.owner.upgrade().context("Runner cerrado")?;
        let _gate=runner.mutations.lock().unwrap();
        self.check()?;
        runner.authorized(&self.scope,|_,check|{
                let id=self.command["sessionId"].as_str().unwrap();
                ensure!(control.generation==1 && !control.stop.load(Ordering::Acquire),"Hija detenida");
                let db=runner.db.lock().unwrap();
                db.ensure_capacity()?;
                let s=db.session(id)?.context("Hija ausente")?;
                ensure!(s["status"]=="running" && s["cwd"]==json!(self.cwd) && s["codex"]["generation"]==1 &&
                    control.thread.get().is_some_and(|t|s["codex"]["nativeThreadId"]==*t),"Hija no disponible");
                ensure!(db.0.execute("UPDATE orchestration_launches SET state='unknown',updated_at=unixepoch() WHERE operation_id=? AND state='starting'",[&self.operation])?==1,"Intento ya consumido");
                let start=crate::codex_store::start_initial(&db.0,&self.command)?;
                ensure!(start["shouldSend"]==true,"Entrega ya registrada");
                drop(db);
                check()?;
                send(Intent::Start{claim:start["result"].clone(),command_id:self.command["commandId"].as_str().unwrap().into(),prompt:self.command["prompt"].as_str().unwrap().into()})
            })
    }
}

impl Runner {
    pub(super) fn check_epoch(&self,scope:&Scope)->Result<()> {
        let authority=self.authority.lock().unwrap();
        ensure!(authority.epoch(&scope.parent)==scope.epoch,"Canal caducado");
        authority.current(&scope.parent,&scope.generation)?;
        Ok(())
    }

    pub(super) fn authorized<T>(&self,scope:&Scope,action:impl FnOnce(&ProcessGrant,&dyn Fn()->Result<()>) -> Result<T>) -> Result<T> {
        ensure!(!self.quitting.load(Ordering::Acquire),"Runner cerrado");
        let id=&scope.parent;
        let observed=self.db.lock().unwrap().session(id)?;
        let generation=observed.as_ref().map(|s|self.process_generation(s));
        if self.authority.lock().unwrap().drop_stale(id,generation.as_deref()) {
            self.admissions.lock().unwrap().revision+=1;
        }
        let session=observed.context("Padre ausente")?;
        let check=||{
            self.check_custody(&session)?;
            self.check_epoch(scope)
        };
        ensure!(self.process_generation(&session)==scope.generation && session["codex"]["generation"].is_number(),"Canal caducado");
        let grant={
            let authority=self.authority.lock().unwrap();
            ensure!(authority.epoch(id)==scope.epoch,"Canal caducado");
            authority.current(id,&scope.generation)?.clone()
        };
        ensure!(grant.scope().0=="codex" && session["cwd"]==grant.scope().1,"Padre incompatible");
        self.admissions.lock().unwrap().verify(&self.data_dir,id,false)?;
        check()?;
        let result=action(&grant,&check)?;
        check()?;
        Ok(result)
    }

    pub(super) fn restricted(self:&Arc<Self>,scope:&Scope,op:&str,args:&Value) -> Result<Value> {
        crate::rpc_contract::restricted_args(op,args).map_err(anyhow::Error::msg)?;
        if matches!(op,"orchestration_wait"|"orchestration_send"|"orchestration_results"){
            return self.messaging(scope,op,args,None)
        }
        ensure!(op!="orchestration_report","Solo la hija puede informar");
        let _workspace=if op=="orchestration_launch"{Some(self.workspace_mutations.lock().unwrap())}else{None};
        let _gate=self.mutations.lock().unwrap();
        let parent=&scope.parent;
        let key=args["idempotencyKey"].as_str().unwrap_or_default();
        let digest=format!("{:x}",Sha256::digest(serde_json::to_vec(args)?));
        let mut pending=None;
        let existing=self.authorized(scope,|grant,_|{
                let db=self.db.lock().unwrap();
                if op=="orchestration_children"{
                    let rows=db.0.prepare("SELECT l.child_id,s.status FROM orchestration_links l JOIN sessions s ON s.id=l.child_id WHERE l.parent_id=? ORDER BY l.created_at,l.child_id")?
                    .query_map([parent],|r|Ok(json!({"sessionId":r.get::<_,String>(0)?,"status":r.get::<_,String>(1)?})))?.collect::<rusqlite::Result<Vec<_>>>()?;
                    return Ok(Some(json!({"children":rows})))
                }
                let receipt=store::receipt(&db.0,parent,key,(op=="orchestration_launch").then_some(digest.as_str()))?;
                if receipt.is_some(){return Ok(receipt)}
                ensure!(op=="orchestration_launch","Recibo desconocido");
                let requested=Path::new(args["cwd"].as_str().unwrap());
                let directory=grant.directory(&db.0,&self.data_dir,requested,self.settings.limit())?;
                let cwd=Path::new(grant.scope().1).join(requested).components().collect::<PathBuf>();
                pending=Some((directory,cwd));
                Ok(None)
            })?;
        if let Some(receipt)=existing{return Ok(receipt)}
        let (directory,cwd)=pending.context("Falta reserva")?;
        let id=new_uuid()?;
        let command=json!({"sessionId":id,"generation":1,"commandId":new_uuid()?,"turnId":new_uuid()?,"attemptId":new_uuid()?,"prompt":args["prompt"]});
        let initial=Initial{owner:Arc::downgrade(self),scope:scope.clone(),directory,cwd:cwd.clone(),key:key.into(),digest,operation:new_uuid()?,command};
        let result=self.launch_codex(&id,&json!({"title":args["title"],"cwd":cwd}),None,Some(initial));
        let mut db=self.db.lock().unwrap();
        if let Err(e)=result {
            if db.session(&id)?.is_none(){return Err(e)}
            db.state(&id,"failed",json!({"reason":"No se confirmó el arranque"}))?;
            store::reconcile(&db.0,Some(&id),true)?;
        }
        store::receipt(&db.0,parent,key,None)?.context("Sin recibo")
    }

    // One private socket per worker. Its bearer can authorize only the next
    // confirmed epoch. Revocation cannot be undone by reusing an old handle.
    pub(super) fn channel(self:&Arc<Self>,id:&str,generation:i64,done:Arc<AtomicBool>,child:Option<Arc<orchestration_queue::Mailbox>>) -> Result<Channel> {
        let scope=Scope{parent:id.into(),generation:format!("{}:{generation}",self.generation),epoch:self.authority.lock().unwrap().epoch(id)+1};
        let name=new_uuid()?;
        let socket=self.socket.with_file_name(&name[..12]);
        let listener=UnixListener::bind(&socket)?;
        let handle=self.data_dir.join(format!("launch-{name}.json"));
        let mut file=OpenOptions::new().create_new(true).write(true).mode(0o600).open(&handle)?;
        let runner=std::env::current_exe()?;
        #[cfg(test)]
        let runner=if self.test_provider.is_some(){runner.parent().unwrap().parent().unwrap().join("aw-runner")}else{runner};
        let channel=Channel{runner,handle,socket};
        listener.set_nonblocking(true)?;
        let mut bytes=[0u8;32];File::open("/dev/urandom")?.read_exact(&mut bytes)?;
        let credential=STANDARD.encode(bytes);
        serde_json::to_writer(&mut file,&json!({"socket":channel.socket,"credential":credential,"child":child.is_some()}))?;
        let owner=Arc::downgrade(self);
        thread::Builder::new().name("jauria-sesiones".into()).spawn(move||{
                let clients=Arc::new(AtomicUsize::new(0));
                while !done.load(Ordering::Acquire) && owner.strong_count()>0 {
                    let mut stream=match listener.accept() {
                        Ok((s,_))=>s,
                        Err(e) if e.kind()==std::io::ErrorKind::WouldBlock=>{thread::sleep(Duration::from_millis(40));continue},
                        Err(_)=>break
                    };
                    // Do not expose transport or provider errors to the agent.
                    if clients.load(Ordering::Acquire)>=8 {continue}
                    if let Some(runner)=owner.upgrade() {
                        // A wait must not monopolize the listener for other destinations.
                        clients.fetch_add(1,Ordering::AcqRel);
                        let permit=ClientPermit(clients.clone());
                        let (scope,credential,child)=(scope.clone(),credential.clone(),child.clone());
                        let _=thread::Builder::new().name("jauria-restricted".into()).spawn(move||{
                            let _permit=permit;
                            let _=runner.serve_channel(&mut stream,&scope,&credential,child.as_ref());
                        });
                    }
                }
            })?;
        Ok(channel)
    }

    fn serve_channel(self:&Arc<Self>,stream:&mut UnixStream,scope:&Scope,credential:&str,child:Option<&Arc<orchestration_queue::Mailbox>>) -> Result<()> {
        stream.set_nonblocking(false)?;
        stream.set_read_timeout(Some(Duration::from_secs(2)))?;
        stream.set_write_timeout(Some(Duration::from_secs(2)))?;
        let mut line=Vec::new();
        BufReader::new((&mut *stream).take(MAX_REQUEST as u64)).read_until(b'\n',&mut line)?;
        ensure!(line.last()==Some(&b'\n'),"Solicitud incompleta");
        let v:Value=serde_json::from_slice(&line)?;
        let supplied=v["credential"].as_str().unwrap_or_default();
        ensure!(supplied.len()==credential.len() && supplied.bytes().zip(credential.bytes()).fold(0,|v,(a,b)|v|(a^b))==0,"Canal inválido");
        #[cfg(target_os="macos")]
        {
            let jobs=self.codex_jobs.lock().unwrap();
            let job=jobs.get(&scope.parent).context("Canal cerrado")?;
            verify_peer(&stream,job.control.pid.load(Ordering::Acquire))?;
        }
        let op=v["op"].as_str().unwrap_or_default();
        let reply=if let Some(mail)=child{
            ensure!(op=="orchestration_report" && scope.parent==mail.id,"Operación no permitida");
            crate::rpc_contract::restricted_args(op,&v["args"]).map_err(anyhow::Error::msg)?;
            self.messaging(&mail.scope,op,&v["args"],Some(mail))?
        }else{self.restricted(scope,op,&v["args"])?};
        writeln!(stream,"{reply}")?;
        Ok(())
    }
}

// A leaked handle from another session of the same Unix account is insufficient.
// Require the connecting MCP process to descend from this owned app-server.
#[cfg(target_os="macos")]
fn verify_peer(stream:&UnixStream,provider:u32) -> Result<()> {
    let mut pid:libc::pid_t=0;
    let mut len=std::mem::size_of_val(&pid) as libc::socklen_t;
    // SAFETY: pid and len are writable and point to the expected ABI types.
    ensure!(provider>1 && unsafe{libc::getsockopt(stream.as_raw_fd(),libc::SOL_LOCAL,libc::LOCAL_PEERPID,(&mut pid as *mut libc::pid_t).cast(),&mut len)}==0,"Origen MCP desconocido");
    for _ in 0..16 {
        if pid<=1 {break}
        let mut info:libc::proc_bsdinfo=unsafe{std::mem::zeroed()};
        let size=std::mem::size_of_val(&info) as i32;
        // SAFETY: the buffer spans exactly one proc_bsdinfo.
        if unsafe{libc::proc_pidinfo(pid,libc::PROC_PIDTBSDINFO,0,(&mut info as *mut libc::proc_bsdinfo).cast(),size)}!=size {break}
        if info.pbi_ppid==provider{return Ok(())}
        pid=info.pbi_ppid as i32;
    }
    bail!("Canal de otro proceso")
}
