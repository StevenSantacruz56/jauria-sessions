//! Only the owning Codex actor consumes its FIFO. No background sender and
//! no lock held while a caller waits for a native observation.
use super::*;
use runner_launch::Scope;
use crate::{codex_runtime::{Control,Intent},orchestration_store::messages as store,native_sessions::new_uuid};
use rusqlite::{OptionalExtension,params};

pub(crate) struct Mailbox {
    owner:std::sync::Weak<Runner>,
    pub(super) id:String,
    pub(super) scope:Scope,
    dirty:AtomicBool,
    suspended:AtomicBool,
    revision:Mutex<u64>,
    changed:Condvar,
}

impl Mailbox{
    pub(super) fn new(owner:&Arc<Runner>,id:&str,scope:Scope)->Arc<Self>{
        Arc::new(Self{owner:Arc::downgrade(owner),id:id.into(),scope,dirty:Default::default(),suspended:Default::default(),revision:Default::default(),changed:Default::default()})
    }

    pub fn notify(&self){
        *self.revision.lock().unwrap()+=1;
        self.changed.notify_all();
        if let Some(owner)=self.owner.upgrade(){owner.admissions.lock().unwrap().revision+=1;}
    }

    pub fn ready(&self){self.dirty.store(true,Ordering::Release)}
    pub fn dispatch(
        &self, c:&Control, previous:&str,
        verify:impl Fn(&crate::orchestration::Directory,&Path)->Result<()>,
        send:impl FnOnce(Intent)->Result<()>
    )->Result<()>{
        if self.suspended.load(Ordering::Acquire) || !c.ready.load(Ordering::Acquire) || !self.dirty.swap(false,Ordering::AcqRel){return Ok(())}
        let Some(r)=self.owner.upgrade() else{return Ok(())};
        let _gate=r.mutations.lock().unwrap();
        if self.suspended.load(Ordering::Acquire) || !c.ready.load(Ordering::Acquire) || c.stop.load(Ordering::Acquire){return Ok(())}
        // A late completion can still see an idle SQLite row after custody ended.
        let parent={
            let jobs=r.codex_jobs.lock().unwrap();
            let current=jobs.get(&self.id).is_some_and(|j|j.live() && j.control.mailbox.as_deref().is_some_and(|m|std::ptr::eq(m,self)));
            if !current || !Self::open(c){return Ok(())}
            let Some(parent)=jobs.get(&self.scope.parent).filter(|j|j.live() && Self::open(&j.control)) else{
                return Ok(())
            };
            parent.control.clone()
        };
        let mut claimed=false;
        let result=r.authorized(&self.scope,|grant,check|{
            let db=r.db.lock().unwrap();
            store::expire(&db.0)?;
            let next=db.0.query_row(
                "SELECT id,body,generation,epoch,sender FROM orchestration_messages
                WHERE child=? AND state='queued' ORDER BY seq LIMIT 1",
                [&self.id],|row|Ok((row.get::<_,String>(0)?,row.get::<_,String>(1)?,
                        row.get::<_,i64>(2)?,row.get::<_,i64>(3)?,row.get::<_,String>(4)?))
            ).optional()?;
            let Some((cid,prompt,generation,epoch,sender))=next else{return Ok(())};
            ensure!(generation==c.generation && epoch==self.scope.epoch as i64 && sender==self.scope.parent,"Canal caducado");
            let session=db.session(&self.id)?.context("Hija ausente")?;
            ensure!(self.live(c,&session) && session["codex"]["status"]=="idle","Conexión incierta");
            if store::permission(&db.0,&self.id)?{return Ok(())}
            db.ensure_capacity()?;
            let cwd=Path::new(session["cwd"].as_str().context("Carpeta desconocida")?);
            let dir=crate::orchestration::Directory::open(Path::new(grant.scope().1),cwd)?;
            grant.check_directory(&dir,cwd)?;

            let (dev,ino)=dir.identity()?;
            ensure!(db.0.query_row("SELECT EXISTS(SELECT 1 FROM orchestration_launches WHERE child_id=? AND parent_id=? AND cwd_dev=? AND cwd_ino=?)",params![self.id,sender,dev,ino],|row|row.get::<_,bool>(0))?,"Cambió la carpeta");
            verify(&dir,cwd)?;
            let tid=new_uuid()?;
            let command=json!({"sessionId":self.id,"commandId":cid,"attemptId":new_uuid()?,"turnId":tid,"generation":generation,"prompt":prompt});
            // Commit uncertainty before the irreversible write. A crash never requeues.
            store::reserve(&db.0,&self.id,&cid,previous,&tid)?;
            let start=crate::codex_store::start_initial(&db.0,&command)?;
            claimed=true;
            ensure!(start["shouldSend"]==true && c.ready.swap(false,Ordering::AcqRel),"Reserva consumida");
            drop(db);
            verify(&dir,cwd)?;
            ensure!(Self::open(c) && Self::open(&parent),"Canal cerrado");
            check()?;
            send(Intent::Start{claim:start["result"].clone(),prompt,command_id:cid})
        });
        if result.is_err(){
            self.suspended.store(true,Ordering::Release);
            store::suspend(&r.db.lock().unwrap().0,Some(&self.id),"uncertain")?;
            self.notify();
            if claimed {bail!("Entrega no confirmada")}
        }else if claimed {self.notify();}
        Ok(())
    }

    fn open(c:&Control)->bool{
        c.stop_cause.load(Ordering::Acquire)==crate::codex_runtime::STOP_NONE && !c.stop.load(Ordering::Acquire)
    }

    pub(super) fn live(&self,c:&Control,s:&Value)->bool{
        s["status"]=="running" && s["codex"]["generation"]==c.generation && c.generation==1 &&
        c.thread.get().is_some_and(|t|s["codex"]["nativeThreadId"]==*t) && Self::open(c)
    }
}

impl Runner{
    pub(super) fn notify_family(&self,id:&str){
        let mailboxes:Vec<_>=self.codex_jobs.lock().unwrap().values()
            .filter_map(|job|job.control.mailbox.clone())
            .filter(|m|m.scope.parent==id || m.id==id).collect();
        for mailbox in mailboxes {mailbox.notify()}
    }
    pub(super) fn messaging(
        &self, scope:&Scope, op:&str, args:&Value, reporter:Option<&Arc<Mailbox>>
    )->Result<Value>{
        let child=reporter.map(|m|m.id.as_str()).or_else(||args["sessionId"].as_str()).context("Falta hija")?;
        ensure!(reporter.is_some()==(op=="orchestration_report"),"Canal inválido");
        let after=args["afterEvent"].as_i64().unwrap_or(0);
        let deadline=Instant::now()+Duration::from_millis(args["timeoutMs"].as_u64().unwrap_or(0));
        loop{
            let gate=self.mutations.lock().unwrap();
            let control=self.codex_jobs.lock().unwrap().get(child).filter(|j|j.live()).map(|j|j.control.clone());
            let mail=control.as_ref().and_then(|c|c.mailbox.clone());
            let version=mail.as_ref().map(|m|*m.revision.lock().unwrap());
            let answer=self.authorized(scope,|_,check|{
                let db=self.db.lock().unwrap();
                ensure!(db.0.query_row("SELECT EXISTS(SELECT 1 FROM orchestration_links WHERE child_id=? AND parent_id=? AND provider='codex')",params![child,scope.parent],|r|r.get::<_,bool>(0))?,"Parentesco inválido");

                if op=="orchestration_results"{
                    return store::results(&db.0,child,args["after"].as_i64().unwrap(),args["maxBytes"].as_u64().unwrap() as usize).map(Some)
                }
                if op=="orchestration_wait" && let Some(event)=store::event(&db.0,child,after)?{return Ok(Some(event))}
                let s=db.session(child)?.context("Hija ausente")?;
                let active=mail.as_ref().zip(control.as_ref()).filter(|(m,c)|m.scope==*scope && m.live(c,&s));
                let Some((m,c))=active else{
                    let reason=if s["status"]=="starting"{"connection_changed"}
                        else if store::notice(&db.0,child)?.as_deref()==Some("uncertain"){"uncertain"}
                        else{"closed"};
                    if s["status"]!="starting"{
                        store::suspend(&db.0,Some(child),reason)?;
                        if let Some(m)=&mail{m.suspended.store(true,Ordering::Release);m.notify();}
                    }
                    ensure!(reporter.is_none(),"Canal caducado");
                    return Ok(Some(json!({"state":"suspended","reason":reason,"cursor":after})))
                };
                if m.suspended.load(Ordering::Acquire){
                    ensure!(reporter.is_none(),"Canal suspendido");
                    return Ok(Some(json!({"state":"suspended","reason":"uncertain","cursor":after})))
                }
                if let Some(source)=reporter{
                    ensure!(Arc::ptr_eq(source,m),"Generación caducada");
                    let tx=db.0.unchecked_transaction()?;
                    if store::sensitive(args["result"].as_str().context("Falta resultado")?) {
                        store::withhold(&tx,child,c.generation,args)?;
                        check()?;
                        tx.commit()?;
                        m.notify();
                        anyhow::bail!("Resultado rechazado para revisión humana");
                    }
                    let receipt=store::report(&tx,child,c.generation,args)?;
                    check()?;
                    tx.commit()?;
                    m.notify();
                    return Ok(Some(receipt))
                }
                if !matches!(s["codex"]["status"].as_str(),Some("running"|"idle")){
                    m.suspended.store(true,Ordering::Release);
                    store::suspend(&db.0,Some(child),"uncertain")?;
                    m.notify();
                    return Ok(Some(json!({"state":"suspended","reason":"uncertain","cursor":after})))
                }
                if op=="orchestration_send"{
                    let tx=db.0.unchecked_transaction()?;
                    store::expire(&tx)?;
                    db.ensure_capacity()?;
                    let receipt=store::enqueue(&tx,&scope.parent,child,c.generation,scope.epoch,args)?;
                    check()?;
                    tx.commit()?;
                    m.ready();
                    m.notify();
                    return Ok(Some(receipt))
                }
                if store::permission(&db.0,child)?{return Ok(Some(json!({"state":"permission_pending","cursor":after})))}
                if Instant::now()>=deadline{return Ok(Some(json!({"state":"timed_out","cursor":after})))}
                Ok(None)
            })?;
            drop(gate);
            if let Some(value)=answer{return Ok(value)}
            let m=mail.context("Canal cerrado")?;
            let guard=m.revision.lock().unwrap();
            // Periodically reconcile lost custody even without a provider notification.
            let remaining=deadline.saturating_duration_since(Instant::now()).min(Duration::from_millis(500));
            drop(m.changed.wait_timeout_while(guard,remaining,|v|Some(*v)==version).unwrap());
        }
    }
}
