use super::*;
use crate::{orchestration::Decision,orchestration_store as store};

impl Runner {
    pub(super) fn expire_orchestration(&self,id:&str) {
        // Also called before PTY stop acknowledges exit. Queue consumers
        // reconcile lost custody outside this path (wait polls at most 500 ms).
        let mut authority=self.authority.lock().unwrap();
        if authority.revoke(id) {authority.expirations+=1;}
    }

    // Admissions may be doing SQLite I/O. Expiry never takes that lock.
    pub(super) fn orchestration_revision(&self)->u64 {
        let revision=self.admissions.lock().unwrap().revision;
        revision+self.authority.lock().unwrap().expirations
    }

    pub(super) fn process_generation(&self,session:&Value)->String {
        match session["codex"]["generation"].as_i64() {
            Some(n)=>format!("{}:{n}",self.generation),
            None=>self.generation.clone(),
        }
    }

    pub(super) fn check_custody(&self,session:&Value)->Result<()>{
        self.with_custody(session,||Ok(()))
    }

    // Only pin the live process for in-memory publication. SQLite may block
    // indefinitely and telemetry takes lifecycle before codex_jobs.
    fn with_custody(&self,session:&Value,publish:impl FnOnce()->Result<()>)->Result<()>{
        let id=session["id"].as_str().context("Sesión desconocida")?;
        ensure!(session["status"]=="running","Se necesita una sesión activa");
        if let Some(n)=session["codex"]["generation"].as_i64(){
            let jobs=self.codex_jobs.lock().unwrap();
            let job=jobs.get(id).context("Codex sin custodia")?;
            ensure!(session["kind"]=="codex" && job.control.generation==n && job.live()
                && job.control.thread.get().is_some_and(|thread|session["codex"]["nativeThreadId"]==*thread)
                && job.root.to_str()==session["cwd"].as_str()
                && job.control.stop_cause.load(Ordering::Acquire)==crate::codex_runtime::STOP_NONE
                && !job.control.stop.load(Ordering::Acquire),"Codex cambió de generación o terminó");
            return publish()
        }
        let owned=self.owned.lock().unwrap().get(id).cloned().context("PTY sin custodia")?;
        let life=owned.lifecycle.lock().unwrap();
        let live=self.terminal_streams.session(id).context("PTY sin estado vivo")?;
        ensure!(!life.reaped && !life.uncertain && life.stop_cause.is_none()
            && !owned.exited.load(Ordering::Acquire) && live["status"]=="running"
            && live["kind"]==session["kind"] && live["cwd"]==session["cwd"]
            && live["pid"]==owned.pid && session["pid"]==owned.pid
            && !leader_exited(owned.pid) && !leader_exiting(owned.pid),"La PTY cambió o terminó");
        publish()
    }

    pub(super) fn orchestration_tree(&self)->Result<Value>{
        let _gate=self.mutations.lock().unwrap();
        let (mut roots,mut children,mut revision,sessions)={
            let db=self.db.lock().unwrap();
            let (roots,mut children,revision)=self.admissions.lock().unwrap().tree(&db.0,&self.data_dir)?;
            for row in &mut children {
                if let Some(reason)=store::messages::notice(&db.0,row["id"].as_str().unwrap())? {
                    row["queue"]=json!(reason);
                }
            }
            (roots,children,revision,db.sessions()?)
        };
        let expirations=self.authority.lock().unwrap().expirations;
        // An external deletion of history must not hide the revoke action.
        for id in self.authority.lock().unwrap().sessions() {
            if !roots.iter().any(|row|row["id"]==id) {
                roots.push(json!({"id":id,"enabled":false}));
            }
        }
        for row in &mut roots {
            let id=row["id"].as_str().unwrap();
            if children.iter().any(|c|c["id"]==id){continue}
            let session=sessions.iter().find(|s|s["id"]==id);
            // A grant whose session or generation no longer matches is gone for
            // good: restoring the row or the generation later must not revive it.
            let grant=session.and_then(|s|self.authority.lock().unwrap().current(id,&self.process_generation(s)).ok().cloned());
            let keep=match (session,grant) {
                (Some(session),Some(grant))=>{
                    let (kind,cwd,max)=grant.scope();
                    let verified=self.admissions.lock().unwrap().verify(&self.data_dir,id,kind=="claude").is_ok();
                    (verified && session["kind"]==kind && session["cwd"]==cwd && self.check_custody(session).is_ok())
                        .then(||json!({"id":id,"enabled":true,"requiresConfirmation":false,"rootCwd":cwd,"maxChildren":max}))
                }
                _=>None,
            };
            if let Some(enabled)=keep {
                *row=enabled;
            } else if {
                let mut authority=self.authority.lock().unwrap();
                authority.is_active(id) && authority.revoke(id)
            } {
                store::messages::suspend(&self.db.lock().unwrap().0,Some(id),"revoked")?;
                self.notify_family(id);
                for child in children.iter_mut().filter(|c|c["parentId"]==id && c["queue"].is_string() && c["queue"]!="uncertain") {
                    child["queue"]=json!("revoked");
                }
                // Restoring evidence later cannot revive a grant lost with custody.
                let mut admitted=self.admissions.lock().unwrap();
                admitted.revision+=1;
                revision=admitted.revision;
            }
        }
        // A closed parent may already have lost its grant before this read.
        // Reconcile only outstanding messages, preserving terminal receipts.
        let mut closed=Vec::new();
        for row in children.iter_mut().filter(|row|matches!(row["queue"].as_str(),Some("queued"|"permission_pending"|"uncertain"))){
            let id=row["id"].as_str().unwrap();
            let parent=row["parentId"].as_str().unwrap();
            let active=self.codex_jobs.lock().unwrap().get(id).is_some_and(|job|{
                job.live() && job.control.mailbox.as_ref().is_some_and(|m|{
                    m.scope.parent==parent && self.check_epoch(&m.scope).is_ok()
                    && sessions.iter().any(|s|s["id"]==id && m.live(&job.control,s))
                })
            });
            if !active {
                let reason=if row["queue"]=="uncertain"{"uncertain"}else{"closed"};
                closed.push((id.to_owned(),reason));
                row["queue"]=json!(reason);
            }
        }
        if !closed.is_empty(){
            let db=self.db.lock().unwrap();
            for (id,reason) in closed {
                // An uncertain notice survives suspension. Subsequent reads need no write.
                if reason=="uncertain" && !db.0.query_row(
                    "SELECT EXISTS(SELECT 1 FROM orchestration_messages WHERE child=? AND state IN ('queued','uncertain'))",
                    [&id],|row|row.get::<_,bool>(0))? {continue}
                store::messages::suspend(&db.0,Some(&id),reason)?;
            }
        }
        {
            let db=self.db.lock().unwrap();
            for row in &mut children {store::messages::annotate(&db.0,row)?;}
        }
        ensure!(self.authority.lock().unwrap().expirations==expirations,"Cambió la autorización durante la consulta");
        revision+=expirations;
        roots.retain(|row|row["maxChildren"].is_number());
        Ok(json!({"revision":revision,"roots":roots,"children":children}))
    }

    pub(super) fn orchestration_ui(&self,op:&str,args:&Value)->Result<Value>{
        let id=crate::rpc_contract::ui_args(op,args).map_err(anyhow::Error::msg)?;
        let _gate=self.mutations.lock().unwrap();
        let db=self.db.lock().unwrap();
        let session=db.session(id)?.context("Hija ausente")?;
        let generation=self.process_generation(&session);
        ensure!(db.0.query_row("SELECT EXISTS(SELECT 1 FROM orchestration_links WHERE child_id=?)",[id],|r|r.get::<_,bool>(0))?,"Se necesita una hija");
        if op=="orchestration_detail" {
            return store::messages::detail(&db.0,id,&generation,args["after"].as_i64().unwrap(),args["limit"].as_i64().unwrap())
        }
        ensure!(args["generation"]==generation,"Generación caducada");
        if op=="orchestration_review_result" {
            let cursor=args["cursor"].as_i64().unwrap();
            if store::messages::review(&db.0,id,cursor)? {self.admissions.lock().unwrap().revision+=1;}
            return Ok(json!({"id":id,"cursor":cursor}))
        }
        drop(db);
        let message=args["messageId"].as_str().unwrap();
        let mail=self.codex_jobs.lock().unwrap().get(id).and_then(|j|j.control.mailbox.clone()).context("Canal ausente")?;
        let live=||->Result<()>{
            let jobs=self.codex_jobs.lock().unwrap();
            ensure!(jobs.get(id).is_some_and(|j|j.live() && mail.live(&j.control,&session)
                && j.control.mailbox.as_ref().is_some_and(|m|Arc::ptr_eq(m,&mail))),"Canal caducado");
            Ok(())
        };
        live()?;
        self.authorized(&mail.scope,|_,check|{
            let db=self.db.lock().unwrap();
            let tx=db.0.unchecked_transaction()?;
            ensure!(tx.execute("UPDATE orchestration_messages SET body=NULL,state='suspended',reason='cancelled',updated=unixepoch()
                WHERE child=?1 AND id=?2 AND generation=?3 AND sender=?4 AND epoch=?5 AND state='queued' AND created>unixepoch()-86400
                AND EXISTS(SELECT 1 FROM orchestration_links WHERE child_id=?1 AND parent_id=?4 AND provider='codex')",
                rusqlite::params![id,message,session["codex"]["generation"].as_i64(),mail.scope.parent,i64::try_from(mail.scope.epoch)?])?==1,"El mensaje ya no está en cola");
            live()?;
            check()?;
            tx.commit()?;
            mail.notify();
            Ok(json!({"id":id,"messageId":message,"state":"suspended","reason":"cancelled"}))
        })
    }

    pub(super) fn set_orchestration(&self,args:&Value)->Result<Value>{
        let (id,generation,enabled,max)=crate::rpc_contract::orchestration_args(args).map_err(anyhow::Error::msg)?;
        // One read per check: the grant is reconciled with what this read
        // observed before the request may be refused for another generation,
        // so neither a stale request nor an external writer between two reads
        // can leave a mismatched grant alive.
        let session=||->Result<Value>{
            ensure!(!self.quitting.load(Ordering::Acquire),"runner is shutting down");
            let s=self.db.lock().unwrap().session(id)?;
            let observed=s.as_ref().map(|s|self.process_generation(s));
            if self.authority.lock().unwrap().drop_stale(id,observed.as_deref()) {self.admissions.lock().unwrap().revision+=1;}
            let s=s.context("Sesión desconocida")?;
            ensure!(Some(generation)==observed.as_deref(),"La sesión cambió de generación");
            Ok(s)
        };
        if !enabled {
            let _gate=self.mutations.lock().unwrap();
            session()?;
            let mut authority=self.authority.lock().unwrap();
            let quota=authority.current(id,generation).ok().map(|g|g.scope().2);
            let revoked=authority.revoke(id);
            drop(authority);
            if revoked {self.admissions.lock().unwrap().revision+=1;}
            self.notify_family(id);
            let mut db=self.db.lock().unwrap();
            let tx=db.0.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
            store::revoke(&tx,id)?;
            store::messages::suspend(&tx,Some(id),"revoked")?;
            tx.execute("UPDATE orchestration_launches SET state='failed',updated_at=unixepoch() WHERE parent_id=? AND state IN ('reserved','starting')",[id])?;
            let stored=tx.query_row("SELECT coalesce((SELECT max_children FROM orchestration_grants WHERE session_id=?1),?2)",
                rusqlite::params![id,max as i64],|r|r.get::<_,i64>(0))?;
            let max=quota.map(|n|n as i64).unwrap_or(stored);
            tx.commit()?;
            self.refresh_status_cache(&db);
            let revision=self.orchestration_revision();
            return Ok(json!({"id":id,"enabled":false,"maxChildren":max,"revision":revision}))
        }
        let _dialog=self.confirmation.try_lock().map_err(|_|anyhow::anyhow!("Ya hay una confirmación pendiente"))?;
        let (decision,_dir,fence,original)={
            let _gate=self.mutations.lock().unwrap();
            let s=session()?;
            let (decision,dir)=Decision::prepare(&self.db.lock().unwrap().0,&self.data_dir,id,max,self.settings.limit())?;
            self.admissions.lock().unwrap().verify(&self.data_dir,id,s["kind"]=="claude")?;
            self.check_custody(&s)?;
            let epoch=self.authority.lock().unwrap().epoch(id);
            if let Some(channel_epoch)=self.codex_jobs.lock().unwrap().get(id).and_then(|j|j.control.channel_epoch) {
                ensure!(channel_epoch==epoch+1,"Reconecta Codex o abre otra sesión estructurada para renovar el canal MCP");
            }
            (decision,dir,epoch,s)
        };
        // No admission, storage or authority lock across a human decision.
        let confirmed=decision.confirm(#[cfg(test)] &*self.test_dialog.lock().unwrap())?;
        let _gate=self.mutations.lock().unwrap();
        // Fail closed: once the human answered, any refusal below drops the
        // active grant of this session, so no later restore of old values can
        // revive it. Only one confirmation runs at a time (_dialog).
        let outcome=(||->Result<Value>{
            let s=session()?;
            ensure!(s["pid"]==original["pid"] && s["cwd"]==original["cwd"] && s["kind"]==original["kind"],"La sesión cambió");
            self.check_custody(&s)?;
            ensure!(self.authority.lock().unwrap().epoch(id)==fence,"Autorización cancelada");
            let mut db=self.db.lock().unwrap();
            let tx=db.0.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
            let process=tx.query_row("SELECT c.generation,s.pid,c.native_thread_id FROM sessions s LEFT JOIN codex_sessions c ON c.session_id=s.id WHERE s.id=?",[id],
                |row|Ok((row.get::<_,Option<i64>>(0)?,row.get::<_,Option<u32>>(1)?,row.get::<_,Option<String>>(2)?)))?;
            if !(s["codex"]["generation"]==json!(process.0) && s["pid"]==json!(process.1) && s["codex"]["nativeThreadId"]==json!(process.2)) {
                // Fail closed: a grant of a session whose process changed under
                // this check cannot survive a later restore of the old values.
                if self.authority.lock().unwrap().revoke(id) {self.admissions.lock().unwrap().revision+=1;}
                anyhow::bail!("La sesión cambió de proceso");
            }
            confirmed.record(&tx,&self.data_dir,self.settings.limit())?;
            let verify=||self.admissions.lock().unwrap().verify(&self.data_dir,id,s["kind"]=="claude");
            self.check_custody(&s)?;
            verify()?;
            tx.commit()?;
            verify()?;
            if let Some(thread)=process.2 {
                let current=crate::codex_store::get_session(&db.0,id)?;
                ensure!(current["nativeThreadId"]==thread && current["generation"]==json!(process.0),"Cambió el hilo nativo de Codex");
            }
            self.with_custody(&s,||{
                let mut authority=self.authority.lock().unwrap();
                ensure!(authority.epoch(id)==fence,"Autorización cancelada");
                authority.publish(confirmed,generation);
                Ok(())
            })?;
            self.admissions.lock().unwrap().revision+=1;
            self.refresh_status_cache(&db);
            let revision=self.orchestration_revision();
            Ok(json!({"id":id,"enabled":true,"maxChildren":max,"revision":revision}))
        })();
        if outcome.is_err() && self.authority.lock().unwrap().revoke(id) {self.admissions.lock().unwrap().revision+=1;}
        outcome
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::mpsc::channel;

    fn open(root:&Path)->Result<Arc<Runner>>{
        let mut r=Runner::open(root.join("data"),root.join("sock"),root.join("token"))?;
        r.fixture_claude=true;
        Ok(Arc::new(r))
    }
    fn fixture()->Result<(tempfile::TempDir,Arc<Runner>)>{
        let tmp=tempfile::tempdir_in("/tmp")?;
        fs::set_permissions(tmp.path(),fs::Permissions::from_mode(0o700))?;
        let r=open(&tmp.path().canonicalize()?)?;
        Ok((tmp,r))
    }
    fn rpc(r:&Arc<Runner>,op:&str,args:Value)->Result<Value>{
        r.request(json!({"version":1,"token":r.token,"op":op,"args":args}))
    }
    fn args(r:&Runner,id:&str,enabled:bool)->Value {
        json!({"id":id,"generation":format!("{}:1",r.generation),"enabled":enabled,"maxChildren":1})
    }
    fn codex(r:&Runner,id:&str)->Result<std::sync::mpsc::Sender<()>>{
        r.db.lock().unwrap().insert_codex(&json!({"id":id,"title":id,"kind":"codex","cwd":r.data_dir,"status":"running","rows":24,"cols":80}))?;
        let (control,_rx)=crate::codex_runtime::channel(1);
        crate::codex_store::bind_thread(&r.db.lock().unwrap().0,id,1,id)?;
        control.thread.set(id.into()).unwrap();
        let (tx,end)=channel();
        let worker=thread::spawn(move||{let _=end.recv();});
        r.codex_jobs.lock().unwrap().insert(id.into(),CodexJob{root:r.data_dir.clone(),control,worker,done:Default::default()});
        Ok(tx)
    }
    #[test]
    fn restoring_codex_thread_does_not_restore_authority()->Result<()> {
        let (_tmp,r)=fixture()?;
        let _worker=codex(&r,"a")?;
        *r.test_dialog.lock().unwrap()=Box::new(|_|Ok((true,Duration::ZERO)));
        let enabled=rpc(&r,"orchestration_set",args(&r,"a",true))?;
        let external=rusqlite::Connection::open(r.data_dir.join("runner.sqlite"))?;
        external.execute_batch("UPDATE codex_sessions SET native_thread_id='different'")?;
        let denied=rpc(&r,"orchestration_tree",json!({}))?;
        assert_eq!(denied["roots"][0]["enabled"],false);
        assert!(denied["revision"].as_u64().unwrap()>enabled["revision"].as_u64().unwrap());
        assert!(rpc(&r,"orchestration_set",args(&r,"a",true)).is_err());
        external.execute_batch("UPDATE codex_sessions SET native_thread_id='a'")?;
        assert_eq!(rpc(&r,"orchestration_tree",json!({}))?["roots"][0]["enabled"],false);
        Ok(())
    }

    #[test]
    fn restoring_codex_generation_does_not_restore_authority()->Result<()> {
        let (_tmp,r)=fixture()?;
        let _worker=codex(&r,"a")?;
        *r.test_dialog.lock().unwrap()=Box::new(|_|Ok((true,Duration::ZERO)));
        let enabled=rpc(&r,"orchestration_set",args(&r,"a",true))?;
        let external=rusqlite::Connection::open(r.data_dir.join("runner.sqlite"))?;
        let generation:i64=external.query_row("SELECT generation FROM codex_sessions WHERE session_id='a'",[],|row|row.get(0))?;
        external.execute("UPDATE codex_sessions SET generation=?1 WHERE session_id='a'",[generation+1])?;
        let denied=rpc(&r,"orchestration_tree",json!({}))?;
        assert_eq!(denied["roots"][0]["enabled"],false);
        assert!(denied["revision"].as_u64().unwrap()>enabled["revision"].as_u64().unwrap());
        external.execute("UPDATE codex_sessions SET generation=?1 WHERE session_id='a'",[generation])?;
        assert_eq!(rpc(&r,"orchestration_tree",json!({}))?["roots"][0]["enabled"],false,"a restored generation needs a new confirmation");
        Ok(())
    }

    #[test]
    fn reading_the_tree_does_not_cancel_a_pending_confirmation()->Result<()> {
        let (_tmp,r)=fixture()?;
        let _worker=codex(&r,"a")?;
        *r.test_dialog.lock().unwrap()=Box::new(|_|Ok((true,Duration::ZERO)));
        rpc(&r,"orchestration_set",args(&r,"a",true))?;
        let mut off=args(&r,"a",true); off["enabled"]=json!(false);
        rpc(&r,"orchestration_set",off)?;
        let fence=r.authority.lock().unwrap().epoch("a");
        rpc(&r,"orchestration_tree",json!({}))?;
        assert_eq!(r.authority.lock().unwrap().epoch("a"),fence,"an observation must not move the fence of a dialog");
        Ok(())
    }

    #[test]
    fn a_stale_disable_still_drops_a_grant_the_session_no_longer_matches()->Result<()> {
        let (_tmp,r)=fixture()?;
        let _worker=codex(&r,"a")?;
        *r.test_dialog.lock().unwrap()=Box::new(|_|Ok((true,Duration::ZERO)));
        let mut off=args(&r,"a",true); off["enabled"]=json!(false);
        rpc(&r,"orchestration_set",args(&r,"a",true))?;
        let external=rusqlite::Connection::open(r.data_dir.join("runner.sqlite"))?;
        let generation:i64=external.query_row("SELECT generation FROM codex_sessions WHERE session_id='a'",[],|row|row.get(0))?;
        external.execute("UPDATE codex_sessions SET generation=?1 WHERE session_id='a'",[generation+1])?;
        assert!(rpc(&r,"orchestration_set",off).is_err(),"a request for another generation is refused");
        external.execute("UPDATE codex_sessions SET generation=?1 WHERE session_id='a'",[generation])?;
        assert_eq!(rpc(&r,"orchestration_tree",json!({}))?["roots"][0]["enabled"],false,"the stale disable saw another generation and dropped the grant");
        Ok(())
    }

    #[test]
    fn a_stale_enable_still_drops_a_grant_the_session_no_longer_matches()->Result<()> {
        let (_tmp,r)=fixture()?;
        let _worker=codex(&r,"a")?;
        *r.test_dialog.lock().unwrap()=Box::new(|_|Ok((true,Duration::ZERO)));
        rpc(&r,"orchestration_set",args(&r,"a",true))?;
        let external=rusqlite::Connection::open(r.data_dir.join("runner.sqlite"))?;
        let generation:i64=external.query_row("SELECT generation FROM codex_sessions WHERE session_id='a'",[],|row|row.get(0))?;
        external.execute("UPDATE codex_sessions SET generation=?1 WHERE session_id='a'",[generation+1])?;
        assert!(rpc(&r,"orchestration_set",args(&r,"a",true)).is_err(),"a request for another generation is refused");
        external.execute("UPDATE codex_sessions SET generation=?1 WHERE session_id='a'",[generation])?;
        assert_eq!(rpc(&r,"orchestration_tree",json!({}))?["roots"][0]["enabled"],false,"the stale enable saw another generation and dropped the grant");
        Ok(())
    }

    #[test]
    fn a_change_during_the_dialog_drops_the_previous_grant()->Result<()> {
        let (_tmp,r)=fixture()?;
        let _worker=codex(&r,"a")?;
        *r.test_dialog.lock().unwrap()=Box::new(|_|Ok((true,Duration::ZERO)));
        rpc(&r,"orchestration_set",args(&r,"a",true))?;
        let db=r.data_dir.join("runner.sqlite");
        let generation:i64=rusqlite::Connection::open(&db)?.query_row("SELECT generation FROM codex_sessions WHERE session_id='a'",[],|row|row.get(0))?;
        let during=db.clone();
        *r.test_dialog.lock().unwrap()=Box::new(move|_|{
            rusqlite::Connection::open(&during)?.execute("UPDATE codex_sessions SET generation=?1 WHERE session_id='a'",[generation+1])?;
            Ok((true,Duration::ZERO))
        });
        assert!(rpc(&r,"orchestration_set",args(&r,"a",true)).is_err(),"the session changed while the human decided");
        rusqlite::Connection::open(&db)?.execute("UPDATE codex_sessions SET generation=?1 WHERE session_id='a'",[generation])?;
        assert_eq!(rpc(&r,"orchestration_tree",json!({}))?["roots"][0]["enabled"],false,"a restored generation needs a new confirmation");
        Ok(())
    }

    #[test]
    fn revision_advances_when_history_is_rebuilt()->Result<()> {
        let (_tmp,r)=fixture()?;
        let _worker=codex(&r,"a")?;
        let external=rusqlite::Connection::open(r.data_dir.join("runner.sqlite"))?;
        store::grant(&external,"a",r.data_dir.to_str().unwrap(),1,(1,1))?;
        let before=rpc(&r,"orchestration_tree",json!({}))?;
        assert_eq!(before["roots"][0]["requiresConfirmation"],true);
        external.execute_batch("DELETE FROM orchestration_grants")?;
        *r.test_dialog.lock().unwrap()=Box::new(|_|Ok((true,Duration::ZERO)));
        let result=rpc(&r,"orchestration_set",args(&r,"a",true))?;
        assert_eq!(external.query_row("SELECT epoch FROM orchestration_grants",[],|row|row.get::<_,i64>(0))?,1);
        assert!(result["revision"].as_u64().unwrap()>before["revision"].as_u64().unwrap());
        assert_eq!(rpc(&r,"status",json!({}))?["orchestrationRevision"],result["revision"]);
        let tree=rpc(&r,"orchestration_tree",json!({}))?;
        assert_eq!(tree["revision"],result["revision"]);
        assert_eq!(tree["roots"][0]["enabled"],true);
        Ok(())
    }

    #[test]
    fn rpc_requires_dialog_and_never_trusts_external_history()->Result<()>{
        let (tmp,r)=fixture()?;
        let tx=codex(&r,"a")?;
        let set=||rpc(&r,"orchestration_set",args(&r,"a",true));
        let external=rusqlite::Connection::open(r.data_dir.join("runner.sqlite"))?;
        let identity=crate::orchestration::Directory::open(&r.data_dir,Path::new("."))?.identity()?;
        store::grant(&external,"a",r.data_dir.to_str().unwrap(),1,identity)?;
        let root=||Ok::<_,anyhow::Error>(rpc(&r,"orchestration_tree",json!({}))?["roots"][0].clone());
        assert_eq!(root()?["enabled"],false);
        let calls=Arc::new(AtomicUsize::new(0));
        let count=calls.clone();
        *r.test_dialog.lock().unwrap()=Box::new(move|message|{
            assert!(message.contains("Sesión a\nProveedor codex"));
            match count.fetch_add(1,Ordering::Relaxed){
                0=>Ok((false,Duration::ZERO)),
                1=>bail!("error de diálogo"),
                2=>Ok((true,Duration::from_secs(45))),
                _=>Ok((true,Duration::ZERO)),
            }
        });
        let mut forged=args(&r,"a",true);
        forged["nativeConfirmed"]=json!(true);
        assert_eq!(rpc(&r,"orchestration_set",forged).unwrap_err().to_string(),"unexpected argument");
        for reason in ["cancelada","error de diálogo","cancelada"] {
            assert!(set().unwrap_err().to_string().contains(reason));
            assert_eq!(root()?["enabled"],false);
        }
        assert_eq!(set()?["enabled"],true);
        assert_eq!(calls.load(Ordering::Relaxed),4);
        external.execute_batch("UPDATE orchestration_grants SET max_children=7")?;
        assert_eq!(root()?["enabled"],true);
        assert_eq!(root()?["maxChildren"],1);
        assert_eq!(rpc(&r,"orchestration_set",args(&r,"a",false))?["maxChildren"],1);
        external.execute_batch("UPDATE orchestration_grants SET enabled=1")?;
        assert_eq!(root()?["enabled"],false);
        assert_eq!(root()?["requiresConfirmation"],true);
        assert!(r.authority.lock().unwrap().current("a",&format!("{}:1",r.generation)).is_err());
        drop(external);
        drop(tx);
        drop(r);
        let r=open(&tmp.path().canonicalize()?)?;
        let tree=rpc(&r,"orchestration_tree",json!({}))?;
        assert_eq!(tree["roots"][0]["enabled"],false);
        assert_eq!(tree["roots"][0]["requiresConfirmation"],true);
        Ok(())
    }

    #[test]
    fn pending_rpc_checks_own_epoch_and_live_worker()->Result<()>{
        for event in ["a","b","done","generation","stop","finished","root","thread"] {
            let (_tmp,r)=fixture()?;
            let end=codex(&r,"a")?;
            let _b=codex(&r,"b")?;
            let (entered,wait)=channel();
            let (resume,paused)=channel();
            *r.test_dialog.lock().unwrap()=Box::new(move|_|{
                entered.send(())?;
                paused.recv_timeout(Duration::from_secs(5))?;
                Ok((true,Duration::ZERO))
            });
            let owner=r.clone();
            let pending=thread::spawn(move||rpc(&owner,"orchestration_set",args(&owner,"a",true)));
            wait.recv_timeout(Duration::from_secs(5))?;
            match event {
                "a"|"b"=>{rpc(&r,"orchestration_set",args(&r,event,false))?;},
                "thread"=>{r.db.lock().unwrap().0.execute("UPDATE codex_sessions SET native_thread_id=NULL WHERE session_id='a'",[])?;},
                "root"=>r.codex_jobs.lock().unwrap().get_mut("a").unwrap().root.push("changed"),
                "done"=>r.codex_jobs.lock().unwrap()["a"].done.store(true,Ordering::Release),
                "generation"=>r.codex_jobs.lock().unwrap().get_mut("a").unwrap().control.generation=2,
                "stop"=>r.codex_jobs.lock().unwrap()["a"].control.stop.store(true,Ordering::Release),
                _=>{
                    end.send(()).unwrap();
                    let until=Instant::now()+Duration::from_secs(3);
                    while !r.codex_jobs.lock().unwrap()["a"].worker.is_finished(){assert!(Instant::now()<until);thread::yield_now();}
                }
            }
            resume.send(())?;
            assert_eq!(pending.join().unwrap().is_ok(),event=="b","{event}");
            assert_eq!(rpc(&r,"orchestration_tree",json!({}))?["roots"][0]["enabled"]==true,event=="b");
        }
        Ok(())
    }

    fn start(r:&Arc<Runner>)->Result<Value>{
        start_at(r,r.data_dir.join("worktree"))
    }
    fn start_at(r:&Arc<Runner>,cwd:PathBuf)->Result<Value>{
        ensure!(std::process::Command::new("/usr/bin/git").args(["init","-q"]).arg(&cwd).env("HOME",&r.data_dir).status()?.success(),"fixture git");
        rpc(r,"start",json!({"id":"original","kind":"claude","title":"fixture","cwd":cwd,"rows":24,"cols":80}))
    }
    fn enable(r:&Arc<Runner>,id:&str)->Result<Value>{
        rpc(r,"orchestration_set",json!({"id":id,"generation":r.generation,"enabled":true,"maxChildren":1}))
    }

    #[test]
    fn pty_ended_during_confirmation_before_final_checkpoint()->Result<()>{
        let (_tmp,r)=fixture()?;
        start(&r)?;
        r.db.lock().unwrap().0.execute_batch("CREATE TRIGGER delayed BEFORE UPDATE OF status ON sessions BEGIN SELECT RAISE(ABORT,'delayed'); END;")?;
        let child=r.owned.lock().unwrap()["original"].clone();
        let called=Arc::new(AtomicBool::new(false));
        let flag=called.clone();
        *r.test_dialog.lock().unwrap()=Box::new(move|_|{
            child.input(b"exit\n")?;
            assert!(child.wait_done(Duration::from_secs(5)));
            flag.store(true,Ordering::Release);
            Ok((true,Duration::ZERO))
        });
        assert!(enable(&r,"original").is_err());
        assert!(called.load(Ordering::Acquire));
        assert_eq!(r.db.lock().unwrap().session("original")?.unwrap()["status"],"running");
        assert!(rpc(&r,"orchestration_tree",json!({}))?["roots"].as_array().unwrap().is_empty());
        r.db.lock().unwrap().0.execute_batch("DROP TRIGGER delayed")?;
        r.cleanup_owned();
        Ok(())
    }
    #[test]
    fn changed_native_reservation_cancels_pending_and_future_grants()->Result<()> {
        let (_tmp,r)=fixture()?;
        start(&r)?;
        let profile=r.data_dir.clone();
        *r.test_dialog.lock().unwrap()=Box::new(move|_|{
            fs::remove_file(profile.join("native-sessions/original.json"))?;
            crate::native_sessions::reserve(&profile,"original","claude",&crate::native_sessions::new_uuid()?,None)?;
            Ok((true,Duration::ZERO))
        });
        assert!(enable(&r,"original").is_err());
        *r.test_dialog.lock().unwrap()=Box::new(|_|Ok((true,Duration::ZERO)));
        assert!(enable(&r,"original").is_err());
        fs::remove_file(r.data_dir.join("native-sessions/original.json"))?;
        assert!(enable(&r,"original").is_err());
        assert!(rpc(&r,"orchestration_tree",json!({}))?["roots"].as_array().unwrap().is_empty());
        rpc(&r,"stop",json!({"id":"original"}))?;
        r.cleanup_owned();
        Ok(())
    }

    #[test]
    fn resumed_native_root_needs_fresh_dialog()->Result<()>{
        let (tmp,r)=fixture()?;
        start(&r)?;
        *r.test_dialog.lock().unwrap()=Box::new(|_|Ok((true,Duration::ZERO)));
        assert_eq!(enable(&r,"original")?["enabled"],true);
        rpc(&r,"stop",json!({"id":"original"}))?;
        r.cleanup_owned();
        drop(r);
        let r=open(&tmp.path().canonicalize()?)?;
        rpc(&r,"resume_native",json!({"sourceId":"original","id":"continued","rows":24,"cols":80}))?;
        let tree=rpc(&r,"orchestration_tree",json!({}))?;
        assert!(tree["roots"].as_array().unwrap().iter().any(|row|
            row["id"]=="continued" && row["enabled"]==false && row["requiresConfirmation"]==true));
        *r.test_dialog.lock().unwrap()=Box::new(|_|Ok((true,Duration::ZERO)));
        assert_eq!(enable(&r,"continued")?["enabled"],true);
        rpc(&r,"stop",json!({"id":"continued"}))?;
        r.cleanup_owned();
        Ok(())
    }

    #[test]
    fn native_child_survives_resume_chain_restart_and_matching_uuid()->Result<()> {
        let (tmp,r)=fixture()?;
        let original=start(&r)?;
        let cwd=original["cwd"].as_str().unwrap();
        let conversation=crate::native_sessions::load(&r.data_dir,"original")?.unwrap().conversation_id;
        {
            let mut db=r.db.lock().unwrap();
            db.insert(&json!({"id":"parent","kind":"codex","title":"parent","cwd":cwd,"status":"exited","rows":24,"cols":80}))?;
            store::grant(&db.0,"parent",cwd,1,(1,1))?;
            db.0.execute("INSERT INTO orchestration_links VALUES('original','parent','parent','claude',?,1)",[cwd])?;
            store::revoke(&db.0,"parent")?;
        }
        let resume=|r:&Arc<Runner>,source:&str,id:&str|->Result<()>{
            let before=rpc(r,"status",json!({}))?["orchestrationRevision"].as_u64().unwrap();
            rpc(r,"resume_native",json!({"sourceId":source,"id":id,"rows":24,"cols":80}))?;
            let binding=crate::native_sessions::load(&r.data_dir,id)?.unwrap();
            assert_eq!(binding.conversation_id,conversation);
            assert_eq!(binding.resumed_from.as_deref(),Some(source));
            let tree=rpc(r,"orchestration_tree",json!({}))?;
            assert!(tree["revision"].as_u64().unwrap()>before);
            assert_eq!(rpc(r,"status",json!({}))?["orchestrationRevision"],tree["revision"]);
            assert!(tree["children"].as_array().unwrap().iter().any(|c|c["id"]==id && c["parentId"]=="parent"));
            assert!(enable(r,id).unwrap_err().to_string().contains("hija"));
            if id=="again" {
                *r.test_dialog.lock().unwrap()=Box::new(|_|Ok((true,Duration::ZERO)));
                fs::remove_file(r.data_dir.join("native-sessions/again.json"))?;
                r.check_custody(&r.db.lock().unwrap().session(id)?.unwrap())?;
                let after=rpc(r,"orchestration_tree",json!({}))?;
                let result=enable(r,id);
                assert_eq!(after["children"],tree["children"]);
                assert!(result.unwrap_err().to_string().contains("hija"));
            }
            rpc(r,"stop",json!({"id":id}))?;
            Ok(())
        };
        rpc(&r,"stop",json!({"id":"original"}))?;
        resume(&r,"original","next")?;
        r.cleanup_owned();
        drop(r);
        let r=open(&tmp.path().canonicalize()?)?;
        resume(&r,"next","again")?;
        crate::native_sessions::reserve(&r.data_dir,"alias","claude",&conversation.to_ascii_uppercase(),None)?;
        r.db.lock().unwrap().insert(&json!({"id":"alias","title":"alias","kind":"claude","cwd":cwd,"status":"running","rows":24,"cols":80}))?;
        assert!(enable(&r,"alias").unwrap_err().to_string().contains("hija"));
        r.cleanup_owned();
        Ok(())
    }

    #[test]
    fn launch_concurrent_replay_and_revoke_before_send()->Result<()> {
        for revoke in [false,true] {
            let (_tmp,r)=fixture()?;
            let _worker=codex(&r,"a")?;
            let scope=runner_launch::Scope{parent:"a".into(),generation:format!("{}:1",r.generation),epoch:1};
            let request=json!({"provider":"codex","cwd":".","title":"Tarea","prompt":"fixture","idempotencyKey":"one"});
            let op="orchestration_launch";
            assert!(r.restricted(&scope,op,&request).is_err());
            *r.test_dialog.lock().unwrap()=Box::new(|_|Ok((true,Duration::ZERO)));
            rpc(&r,"orchestration_set",args(&r,"a",true))?;
            let mut tasks=vec![];
            for _ in 0..6 {
                let (owner,scope,request)=(r.clone(),scope.clone(),request.clone());
                tasks.push(thread::spawn(move||owner.restricted(&scope,op,&request)));
            }
            let first=tasks.pop().unwrap().join().unwrap()?;
            for task in tasks {assert_eq!(first,task.join().unwrap()?);}
            assert_eq!(first["state"],"starting");
            let id=first["sessionId"].as_str().unwrap();
            let mut conflict=request.clone();
            conflict["prompt"]=json!("otro");
            assert!(r.restricted(&scope,op,&conflict).is_err());
            conflict["idempotencyKey"]=json!("two");
            assert!(r.restricted(&scope,op,&conflict).is_err());
            assert_eq!(r.restricted(&scope,"orchestration_children",&json!({}))?["children"].as_array().unwrap().len(),1);
            let initial=r.pending_launches.lock().unwrap().pop().unwrap();
            assert!(r.pending_launches.lock().unwrap().is_empty());
            let (control,_)=crate::codex_runtime::channel(1);
            control.thread.set("thread".into()).unwrap();
            {
                let mut db=r.db.lock().unwrap();
                crate::codex_store::bind_thread(&db.0,id,1,"thread")?;
                db.activate(id,77)?;
            }
            assert!(rpc(&r,"orchestration_set",args(&r,id,true)).unwrap_err().to_string().contains("hija"));
            if revoke {rpc(&r,"orchestration_set",args(&r,"a",false))?;}
            let mut calls=0;
            let result=initial.submit(&control,|intent|{
                assert!(matches!(intent,crate::codex_runtime::Intent::Start{..}));
                calls+=1;
                Ok(())
            });
            if revoke {
                assert!(result.is_err());
                assert_eq!(calls,0);
                assert_eq!(store::receipt(&r.db.lock().unwrap().0,"a","one",None)?.unwrap()["state"],"failed");
                rpc(&r,"orchestration_set",args(&r,"a",true))?;
                assert!(r.restricted(&scope,op,&request).is_err());
            } else {
                result?;
                assert_eq!(calls,1);
                let lost=r.restricted(&scope,"orchestration_receipt",&json!({"idempotencyKey":"one"}))?;
                assert_eq!(lost["state"],"unknown");
                assert_eq!(lost,r.restricted(&scope,op,&request)?);
                assert!(r.pending_launches.lock().unwrap().is_empty());
            }
        }
        Ok(())
    }

    #[test]
    fn launch_rejects_replaced_root_even_with_original_subdirectory()->Result<()> {
        let (_tmp,r)=fixture()?;
        let _worker=codex(&r,"a")?;
        fs::create_dir(r.data_dir.join("sub"))?;
        *r.test_dialog.lock().unwrap()=Box::new(|_|Ok((true,Duration::ZERO)));
        rpc(&r,"orchestration_set",args(&r,"a",true))?;
        let scope=runner_launch::Scope{parent:"a".into(),generation:format!("{}:1",r.generation),epoch:1};
        r.restricted(&scope,"orchestration_launch",&json!({"provider":"codex","cwd":"sub","title":"Tarea","prompt":"fixture","idempotencyKey":"one"}))?;
        let initial=r.pending_launches.lock().unwrap().pop().unwrap();
        initial.check()?;
        let old=r.data_dir.with_extension("old");
        fs::rename(&r.data_dir,&old)?;
        fs::create_dir(&r.data_dir)?;
        fs::rename(old.join("sub"),r.data_dir.join("sub"))?;
        assert!(initial.check().unwrap_err().to_string().contains("raíz"));
        Ok(())
    }

    fn with_busy_child(test:impl FnOnce(&Arc<Runner>,&runner_launch::Scope,&str,&crate::codex_runtime::Control,
        &Arc<orchestration_queue::Mailbox>,crate::codex_runtime::Intent)->Result<()>)->Result<()>{
        let (_tmp,r)=fixture()?;
        let _parent=codex(&r,"parent")?;
        *r.test_dialog.lock().unwrap()=Box::new(|_|Ok((true,Duration::ZERO)));
        rpc(&r,"orchestration_set",args(&r,"parent",true))?;
        let scope=runner_launch::Scope{parent:"parent".into(),generation:format!("{}:1",r.generation),epoch:1};
        let receipt=r.restricted(&scope,"orchestration_launch",&json!({"provider":"codex","cwd":".","title":"T","prompt":"fixture","idempotencyKey":"launch"}))?;
        let id=receipt["sessionId"].as_str().unwrap();
        let initial=r.pending_launches.lock().unwrap().pop().unwrap();
        let (mut c,_rx)=crate::codex_runtime::channel(1);
        c.orchestrated_child=true;
        let mail=orchestration_queue::Mailbox::new(&r,id,scope.clone());
        c.mailbox=Some(mail.clone());
        c.thread.set("thread".into()).unwrap();
        {
            let mut db=r.db.lock().unwrap();
            crate::codex_store::bind_thread(&db.0,id,1,"thread")?;
            db.activate(id,77)?;
        }
        let (_child,end)=channel::<()>();
        let worker=thread::spawn(move||{let _=end.recv();});
        r.codex_jobs.lock().unwrap().insert(id.into(),CodexJob{root:r.data_dir.clone(),control:c.clone(),worker,done:Default::default()});
        let mut pending=None;
        initial.submit(&c,|intent|{pending=Some(intent);Ok(())})?;
        test(&r,&scope,id,&c,&mail,pending.unwrap())
    }

    #[test]
    fn ui_cancel_is_fenced_and_cannot_cancel_claimed_messages()->Result<()>{
        with_busy_child(|r,scope,id,c,mail,initial|{
            assert_eq!(rpc(r,"status",json!({}))?["orchestrationUiVersion"],1);
            let send=|key|r.restricted(scope,"orchestration_send",&json!({"sessionId":id,"text":"private-fixture","idempotencyKey":key}));
            let first=send("one")?;
            let last=send("two")?;
            let detail=|after|rpc(r,"orchestration_detail",json!({"id":id,"after":after,"limit":1}));
            let page=detail(0)?;
            assert_eq!(page["hasMore"],true);
            assert!(!page.to_string().contains("private-fixture"));
            assert_eq!(detail(page["nextCursor"].as_i64().unwrap())?["items"][0]["id"],last["messageId"]);
            let cancel=|child:&str,msg:&Value,g:&Value|rpc(r,"orchestration_cancel_pending",json!({"id":child,"messageId":msg["messageId"],"generation":g}));
            let g=&page["generation"];
            assert!(cancel("parent",&last,g).is_err());
            assert!(cancel(id,&last,&json!("old")).is_err());
            let revision=r.orchestration_revision();
            assert_eq!(cancel(id,&last,g)?["reason"],"cancelled");
            assert!(r.orchestration_revision()>revision);
            assert!(cancel(id,&last,g).is_err());
            assert_eq!(send("two")?["reason"],"cancelled");
            assert_eq!(r.orchestration_tree()?["children"][0]["queue"],"queued");
            let tid=crate::codex_runtime::simulated_completion(&r.db,c,initial,"native")?;
            mail.dispatch(c,&tid,|_,_|Ok(()),|_|Ok(()))?;
            assert!(cancel(id,&first,g).is_err());
            assert_eq!(detail(0)?["items"][0]["state"],"uncertain");
            Ok(())
        })
    }

    #[test]
    fn ui_cancel_loses_authority_after_detail()->Result<()>{
        with_busy_child(|r,scope,id,_,_,_|{
            let msg=r.restricted(scope,"orchestration_send",&json!({"sessionId":id,"text":"queued","idempotencyKey":"one"}))?;
            let page=rpc(r,"orchestration_detail",json!({"id":id,"after":0,"limit":16}))?;
            r.expire_orchestration("parent");
            assert!(rpc(r,"orchestration_cancel_pending",json!({"id":id,"messageId":msg["messageId"],"generation":page["generation"]})).is_err());
            assert!(r.db.lock().unwrap().0.query_row("SELECT state='queued' AND body IS NOT NULL FROM orchestration_messages WHERE child=?",[id],|row|row.get::<_,bool>(0))?);
            Ok(())
        })
    }

    #[test]
    fn ui_cancel_rolls_back_when_authority_expires_during_write()->Result<()>{
        static BUSY:AtomicBool=AtomicBool::new(false);
        with_busy_child(|r,scope,id,_,_,_|{
            let msg=r.restricted(scope,"orchestration_send",&json!({"sessionId":id,"text":"queued","idempotencyKey":"one"}))?;
            let page=rpc(r,"orchestration_detail",json!({"id":id,"after":0,"limit":16}))?;
            let args=json!({"id":id,"messageId":msg["messageId"],"generation":page["generation"]});
            let external=rusqlite::Connection::open(r.data_dir.join("runner.sqlite"))?;
            external.execute_batch("BEGIN IMMEDIATE")?;
            r.db.lock().unwrap().0.busy_handler(Some(|count|{
                BUSY.store(true,Ordering::Release);
                thread::sleep(Duration::from_millis(5));
                count<600
            }))?;
            let owner=r.clone();
            let writer=thread::spawn(move||rpc(&owner,"orchestration_cancel_pending",args));
            let deadline=Instant::now()+Duration::from_secs(2);
            while !BUSY.load(Ordering::Acquire) && Instant::now()<deadline {thread::yield_now();}
            assert!(BUSY.load(Ordering::Acquire));
            assert!(r.codex_jobs.try_lock().is_ok() && r.authority.try_lock().is_ok());
            r.expire_orchestration("parent");
            external.execute_batch("ROLLBACK")?;
            assert!(writer.join().unwrap().is_err());
            assert!(external.query_row("SELECT state='queued' AND body IS NOT NULL FROM orchestration_messages WHERE child=?",[id],|row|row.get::<_,bool>(0))?);
            Ok(())
        })
    }

    #[test]
    fn ui_initial_bind_changes_revision_before_completion()->Result<()>{
        with_busy_child(|r,_,_,c,_,initial|{
            let tree=r.orchestration_tree()?;
            assert_eq!(tree["children"][0]["launchUnknown"],true);
            crate::codex_runtime::simulated_turn(&r.db,c,initial,"native",||{
                assert!(r.orchestration_revision()>tree["revision"].as_u64().unwrap());
                assert!(r.orchestration_tree()?["children"][0]["launchUnknown"].is_null());
                Ok(())
            })?;
            Ok(())
        })
    }

    #[test]
    fn ui_corrected_result_follows_later_turn()->Result<()>{
        use crate::codex_runtime::simulated_completion;
        with_busy_child(|r,scope,id,c,mail,initial|{
            r.restricted(scope,"orchestration_send",&json!({"sessionId":id,"text":"second","idempotencyKey":"two"}))?;
            let first=simulated_completion(&r.db,c,initial,"first")?;
            let report=|turn:&str,body:&str|r.messaging(scope,"orchestration_report",
                &json!({"turnId":turn,"status":"partial","result":body,"idempotencyKey":turn}),Some(mail));
            assert!(report(&first,"--password synthetic").is_err());
            let mut next=None;
            mail.dispatch(c,&first,|_,_|Ok(()),|intent|{next=Some(intent);Ok(())})?;
            let second=simulated_completion(&r.db,c,next.unwrap(),"second")?;
            report(&second,"B")?;
            let read=|after:i64|r.restricted(scope,"orchestration_results",&json!({"sessionId":id,"after":after,"maxBytes":8192}));
            let page=read(0)?;
            assert_eq!(page["items"][0]["turnId"],second);
            let cursor=page["nextCursor"].as_i64().unwrap();
            let detail=rpc(r,"orchestration_detail",json!({"id":id,"after":0,"limit":16}))?;
            assert_eq!(detail["items"].as_array().unwrap().last().unwrap()["resultCursor"],cursor);
            let child=||r.orchestration_tree().map(|tree|tree["children"][0].clone());
            assert_eq!(child()?["latestResult"],cursor);
            assert!(child()?["reviewedResult"].is_null());
            let review=|n|rpc(r,"orchestration_review_result",json!({"id":id,"generation":detail["generation"],"cursor":n}));
            assert!(review(cursor-1).is_err());
            report(&first,"A")?;
            review(cursor)?;
            assert_eq!(child()?["reviewedResult"],cursor);
            let corrected=read(cursor)?;
            assert_eq!(corrected["items"][0]["turnId"],first);
            let latest=corrected["nextCursor"].as_i64().unwrap();
            assert!(latest>cursor);
            assert_eq!(child()?["latestResult"],latest);
            review(latest)?;
            review(cursor)?;
            *r.db.lock().unwrap()=Store::open(&r.data_dir.join("runner.sqlite"))?;
            assert_eq!(child()?["reviewedResult"],latest);
            Ok(())
        })
    }

    #[test]
    fn ui_withheld_receipt_survives_restart_without_content()->Result<()>{
        with_busy_child(|r,scope,id,c,mail,initial|{
            let tid=crate::codex_runtime::simulated_completion(&r.db,c,initial,"native")?;
            let args=json!({"turnId":tid,"status":"partial","result":"--password synthetic","idempotencyKey":"reply"});
            let revision=r.orchestration_revision();
            assert!(r.messaging(scope,"orchestration_report",&args,Some(mail)).is_err());
            assert!(r.orchestration_revision()>revision);
            *r.db.lock().unwrap()=Store::open(&r.data_dir.join("runner.sqlite"))?;
            assert!(r.orchestration_tree()?["children"][0]["withheld"].is_number());
            let page=rpc(r,"orchestration_detail",json!({"id":id,"after":0,"limit":16}))?;
            assert_eq!(page["items"][0]["reason"],"withheld");
            assert!(page["items"][0].get("result").is_none());
            assert_eq!(r.db.lock().unwrap().0.query_row("SELECT count(body) FROM orchestration_results",[],|r|r.get::<_,i64>(0))?,0);
            Ok(())
        })
    }

    #[test]
    fn messaging_blocked_writer_does_not_delay_pty_done()->Result<()>{
        static BUSY:AtomicBool=AtomicBool::new(false);
        with_busy_child(|r,scope,id,_,_,_|{
            r.settings.set_limit(4)?;
            start_at(r,r.data_dir.with_file_name("pty-worktree"))?;
            enable(r,"original")?;
            let pty=r.owned.lock().unwrap()["original"].clone();
            let external=rusqlite::Connection::open(r.data_dir.join("runner.sqlite"))?;
            external.execute_batch("BEGIN IMMEDIATE")?;
            r.db.lock().unwrap().0.busy_handler(Some(|count|{
                BUSY.store(true,Ordering::Release);
                thread::sleep(Duration::from_millis(5));
                count<600
            }))?;
            let (owner,scope,id)=(r.clone(),scope.clone(),id.to_owned());
            let writer=thread::spawn(move||owner.restricted(&scope,"orchestration_send",
                &json!({"sessionId":id,"text":"fixture","idempotencyKey":"blocked"})));
            let deadline=Instant::now()+Duration::from_secs(2);
            while !BUSY.load(Ordering::Acquire) && Instant::now()<deadline {thread::yield_now();}
            assert!(BUSY.load(Ordering::Acquire));
            let owner=r.clone();
            let telemetry=thread::spawn(move||rpc(&owner,"telemetry",json!({})));
            let deadline=Instant::now()+Duration::from_secs(2);
            while pty.lifecycle.try_lock().is_ok(){
                assert!(Instant::now()<deadline,"telemetry did not pin the PTY");
                thread::yield_now();
            }
            pty.input(b"exit
")?;
            let done=pty.wait_done(Duration::from_secs(1));
            assert!(!writer.is_finished());
            // Revocation during the write must also roll back the new receipt.
            r.expire_orchestration("parent");
            external.execute_batch("ROLLBACK")?;
            telemetry.join().unwrap()?;
            assert!(writer.join().unwrap().is_err());
            assert_eq!(external.query_row("SELECT count(*) FROM orchestration_messages",[],|row|row.get::<_,i64>(0))?,0);
            assert!(done);
            Ok(())
        })
    }

    #[test]
    fn messaging_uncertain_before_queued_survives_suspension()->Result<()>{
        for reason in ["restart","revoked"] {
            with_busy_child(|r,scope,id,c,mail,initial|{
                for key in ["first","second"] {
                    r.restricted(scope,"orchestration_send",&json!({"sessionId":id,"text":"fixture","idempotencyKey":key}))?;
                }
                let tid=crate::codex_runtime::simulated_completion(&r.db,c,initial,"native")?;
                mail.dispatch(c,&tid,|_,_|Ok(()),|_|Ok(()))?;
                assert_eq!(r.orchestration_tree()?["children"][0]["queue"],"uncertain");
                if reason=="restart" {
                    *r.db.lock().unwrap()=Store::open(&r.data_dir.join("runner.sqlite"))?;
                } else {
                    rpc(r,"orchestration_set",args(r,"parent",false))?;
                }
                let latest:String=r.db.lock().unwrap().0.query_row(
                    "SELECT reason FROM orchestration_messages WHERE child=? ORDER BY seq DESC LIMIT 1",[id],|row|row.get(0))?;
                assert_eq!(latest,reason);
                assert_eq!(r.orchestration_tree()?["children"][0]["queue"],"uncertain","{reason}");
                let page=rpc(r,"orchestration_detail",json!({"id":id,"after":0,"limit":16}))?;
                assert_eq!(page["items"][0]["reason"],"uncertain");
                assert!(page["items"].as_array().unwrap().iter().all(|item|item["state"]=="suspended"));
                Ok(())
            })?;
        }
        Ok(())
    }

    #[test]
    fn messaging_close_without_ack_preserves_uncertainty()->Result<()>{
        with_busy_child(|r,scope,id,c,mail,initial|{
            let args=json!({"sessionId":id,"text":"fixture","idempotencyKey":"lost"});
            r.restricted(scope,"orchestration_send",&args)?;
            let tid=crate::codex_runtime::simulated_completion(&r.db,c,initial,"native")?;
            let mut sent=false;
            mail.dispatch(c,&tid,|_,_|Ok(()),|_|{sent=true;Ok(())})?;
            assert!(sent);
            assert_eq!(r.orchestration_tree()?["children"][0]["queue"],"uncertain");
            let receipt=r.restricted(scope,"orchestration_send",&args)?;
            assert_eq!(receipt["reason"],"uncertain");
            r.codex_jobs.lock().unwrap()[id].done.store(true,Ordering::Release);
            r.expire_orchestration(id);
            assert_eq!(r.orchestration_tree()?["children"][0]["queue"],"uncertain");
            assert!(r.db.lock().unwrap().0.query_row("SELECT state='suspended' AND reason='uncertain' AND body IS NULL FROM orchestration_messages WHERE child=?",[id],|row|row.get::<_,bool>(0))?);
            assert_eq!(r.restricted(scope,"orchestration_send",&args)?["reason"],"uncertain");
            mail.ready();
            mail.dispatch(c,&tid,|_,_|Ok(()),|_|panic!("replay"))?;
            Ok(())
        })
    }

    #[test]
    fn messaging_expiry_does_not_wait_for_storage()->Result<()>{
        let (_tmp,r)=fixture()?;
        let db=r.db.lock().unwrap();
        let jobs=r.codex_jobs.lock().unwrap();
        let owner=r.clone();
        let (tx,rx)=channel();
        let worker=thread::spawn(move||{
            owner.expire_orchestration("pty");
            let _=tx.send(());
        });
        let result=rx.recv_timeout(Duration::from_secs(2));
        drop(jobs);
        drop(db);
        worker.join().unwrap();
        result?;
        Ok(())
    }

    #[test]
    fn messaging_closed_parent_never_delivers_queued_messages()->Result<()>{
        with_busy_child(|r,scope,id,c,mail,initial|{
            let receipt=r.restricted(scope,"orchestration_send",&json!({"sessionId":id,"text":"queued","idempotencyKey":"late"}))?;
            assert_eq!(receipt["state"],"queued");
            let tid=crate::codex_runtime::simulated_completion(&r.db,c,initial,"native")?;
            r.codex_jobs.lock().unwrap()["parent"].done.store(true,Ordering::Release);
            r.expire_orchestration("parent");
            mail.dispatch(c,&tid,|_,_|Ok(()),|_|panic!("delivery after parent close"))?;
            assert_eq!(r.orchestration_tree()?["children"][0]["queue"],"closed");
            Ok(())
        })
    }

    #[test]
    fn messaging_closed_child_never_delivers_queued_messages()->Result<()>{
        with_busy_child(|r,scope,id,c,mail,initial|{
            for n in 1..=2 {
                let receipt=r.restricted(scope,"orchestration_send",&json!({"sessionId":id,"text":"queued","idempotencyKey":n.to_string()}))?;
                assert_eq!(receipt["state"],"queued");
            }
            let tid=crate::codex_runtime::simulated_completion(&r.db,c,initial,"native")?;
            let cursor=r.restricted(scope,"orchestration_wait",&json!({"sessionId":id,"afterEvent":0,"timeoutMs":0}))?["cursor"].clone();
            // The worker ended before its final session snapshot is visible.
            r.codex_jobs.lock().unwrap()[id].done.store(true,Ordering::Release);
            r.expire_orchestration(id);
            mail.dispatch(c,&tid,|_,_|Ok(()),|_|panic!("delivery after close"))?;
            assert_eq!(r.orchestration_tree()?["children"][0]["queue"],"closed");
            let wait=r.restricted(scope,"orchestration_wait",&json!({"sessionId":id,"afterEvent":cursor,"timeoutMs":0}))?;
            assert_eq!(wait["reason"],"closed");
            assert_eq!(r.db.lock().unwrap().0.query_row("SELECT count(*) FROM orchestration_messages WHERE child=? AND reason='closed' AND state='suspended' AND body IS NULL AND turn IS NULL",[id],|row|row.get::<_,i64>(0))?,2);
            Ok(())
        })
    }

    #[test]
    fn messaging_three_turns_fifo_duplicate_completion_and_revoke_wait()->Result<()>{
        use crate::codex_runtime::{Intent,simulated_completion};
        with_busy_child(|r,scope,id,c,mail,initial|{
            let mut pending=Some(initial);
            let send=|n|r.restricted(scope,"orchestration_send",&json!({"sessionId":id,"text":format!("step-{n}"),"idempotencyKey":format!("k{n}")}));
            for n in 1..=3 {
                let msg=send(n)?;
                assert_eq!(msg["state"],"queued");
                assert_eq!(send(n)?,msg);
            }
            let wait=|after|r.restricted(scope,"orchestration_wait",&json!({"sessionId":id,"afterEvent":after,"timeoutMs":0}));
            {
                let db=r.db.lock().unwrap();
                db.0.execute("INSERT INTO provider_requests SELECT 'approval',session_id,id,(SELECT id FROM model_attempts WHERE turn_id=t.id),1,'1','command','{}','pending',NULL FROM model_turns t WHERE session_id=?",[id])?;
            }
            assert_eq!(wait(0)?["state"],"permission_pending");
            assert_eq!(send(1)?["state"],"permission_pending");
            let child=&r.orchestration_tree()?["children"][0];
            assert_eq!(child["queue"],"permission_pending");
            assert_eq!(child["permissionPending"],true);
            r.db.lock().unwrap().0.execute_batch("UPDATE provider_requests SET status='invalidated'")?;
            assert_eq!(wait(0)?["state"],"timed_out");
            let mut cursor=0;
            for n in 1..=4 {
                mail.dispatch(c,"unconfirmed",|_,_|Ok(()),|_|panic!("overlap"))?;
                let tid=simulated_completion(&r.db,c,pending.take().unwrap(),&format!("native-{n}"))?;
                let event=wait(cursor)?;
                assert_eq!(event["turnId"],tid);
                cursor=event["cursor"].as_i64().unwrap();
                assert_eq!(wait(cursor)?["state"],"timed_out");
                let report=json!({"turnId":tid,"status":"partial","result":"ok","idempotencyKey":tid});
                assert!(r.restricted(scope,"orchestration_report",&report).is_err());
                assert_eq!(r.messaging(scope,"orchestration_report",&report,Some(mail))?["accepted"],true);
                mail.dispatch(c,&tid,|_,_|Ok(()),|intent|{
                    let Intent::Start{ref prompt,..}=intent else{panic!("unauthorized operation")};
                    assert!(prompt==&format!("step-{n}"));
                    pending=Some(intent);Ok(())
                })?;
                assert_eq!(pending.is_some(),n<4);
            }
            for n in 1..=3{assert_eq!(send(n)?["state"],"delivered");}
            let results=r.restricted(scope,"orchestration_results",&json!({"sessionId":id,"after":0,"maxBytes":8192}))?;
            assert_eq!(results["items"].as_array().unwrap().len(),4);
            let ui=rpc(r,"orchestration_detail",json!({"id":id,"after":0,"limit":16}))?;
            assert_eq!(ui["items"].as_array().unwrap().iter().filter(|i|i["untrusted"]==true && i["result"]=="ok").count(),4);
            assert!(!ui.to_string().contains("step-"));
            assert!(!results.to_string().contains("step-"));
            assert_eq!(r.db.lock().unwrap().0.query_row("SELECT count(*) FROM events WHERE data LIKE '%step-%'",[],|r|r.get::<_,i64>(0))?,0);
            send(4)?;
            let (owner,token,child)=(r.clone(),scope.clone(),id.to_owned());
            let task=thread::spawn(move||owner.restricted(&token,"orchestration_wait",&json!({"sessionId":child,"afterEvent":cursor,"timeoutMs":30000})));
            thread::sleep(Duration::from_millis(60));
            assert!(!task.is_finished());
            let start=Instant::now();
            rpc(r,"orchestration_set",args(r,"parent",false))?;
            assert!(task.join().unwrap().is_err());
            assert!(start.elapsed()<Duration::from_secs(2));
            mail.dispatch(c,"revoked",|_,_|Ok(()),|_|panic!("revoked delivery"))?;
            assert!(send(5).is_err());
            assert_eq!(r.orchestration_tree()?["children"][0]["queue"],"revoked");
            Ok(())
        })
    }

    #[cfg(target_os="macos")]
    mod transport {
        use super::*;
        fn wait(mut ready:impl FnMut()->bool)->Result<()>{
            let end=Instant::now()+Duration::from_secs(12);
            while !ready(){
                ensure!(Instant::now()<end,"Tiempo agotado en el proveedor simulado");
                thread::sleep(Duration::from_millis(15));
            }
            Ok(())
        }
        struct Harness {
            tmp:tempfile::TempDir,
            runner:Arc<Runner>,
            stub_parent:Option<std::sync::mpsc::Sender<()>>,
        }
        impl Drop for Harness {
            fn drop(&mut self){self.stub_parent.take();self.runner.cleanup_owned();}
        }
        fn start(stdio:bool)->Result<Harness>{
            let (tmp,mut r)=fixture()?;
            let home=tmp.path().canonicalize()?;
            let provider=home.join("provider");
            fs::write(&provider,include_str!("../tests/fixtures/orchestration_provider.py"))?;
            fs::set_permissions(&provider,fs::Permissions::from_mode(0o700))?;
            Arc::get_mut(&mut r).unwrap().test_provider=Some(provider);
            r.settings.set_limit(4)?;
            *r.test_dialog.lock().unwrap()=Box::new(|_|Ok((true,Duration::ZERO)));
            let mut h=Harness{tmp,runner:r,stub_parent:None};
            let r=&h.runner;
            let root=if stdio {home.join("root")}else{r.data_dir.clone()};
            for name in ["a","b"] {fs::create_dir_all(root.join(name))?;}
            if !stdio {
                let tx=codex(r,"parent")?;
                rpc(r,"orchestration_set",args(r,"parent",true))?;
                h.stub_parent=Some(tx);return Ok(h)
            }
            rpc(r,"start_codex",json!({"id":"parent","title":"Test","kind":"codex","cwd":root,"rows":24,"cols":80}))?;
            wait(||r.codex_jobs.lock().unwrap()["parent"].control.ready.load(Ordering::Acquire))?;
            rpc(r,"orchestration_set",args(r,"parent",true))?;
            Ok(h)
        }
        fn launch(h:&Harness,name:&str)->Result<String>{
            if h.stub_parent.is_some(){
                let scope=runner_launch::Scope{parent:"parent".into(),generation:format!("{}:1",h.runner.generation),epoch:1};
                let receipt=h.runner.restricted(&scope,"orchestration_launch",&json!({"provider":"codex","cwd":name,"title":name,"prompt":"fixture","idempotencyKey":name}))?;
                ensure!(receipt["state"]!="failed","No se inició el proveedor simulado");
                return Ok(receipt["sessionId"].as_str().unwrap().into())
            }
            let home=h.tmp.path();
            fs::write(home.join(format!("go-{name}")),"")?;
            let receipt=home.join(format!("receipt-{name}"));
            wait(||receipt.exists())?;
            let id=fs::read_to_string(receipt)?;
            ensure!(id!="denied","MCP rechazado");
            Ok(id)
        }
        #[test]
        fn launch_stdio_native_turn()->Result<()>{
            let h=start(true)?;
            let id=launch(&h,"a")?;
            wait(||h.runner.codex_jobs.lock().unwrap().get(&id).is_some_and(|j|j.control.ready.load(Ordering::Acquire)))?;
            assert!(h.tmp.path().join("sent-a").exists());
            Ok(())
        }
        #[test]
        fn launch_worker_resume_quota_and_identity()->Result<()>{
            let h=start(false)?;
            let r=&h.runner;
            let id=launch(&h,"a")?;
            let ready=||r.codex_jobs.lock().unwrap().get(&id).is_some_and(|j|j.control.ready.load(Ordering::Acquire));
            wait(||ready() || r.codex_jobs.lock().unwrap()[&id].worker.is_finished())?;
            assert!(ready(),"{}",r.db.lock().unwrap().session(&id)?.unwrap()["detail"]["reason"]);
            assert!(h.tmp.path().join("sent-a").exists());
            let stop=|sid:&str|->Result<()>{
                r.stop_codex(sid,1)?;
                wait(||r.codex_jobs.lock().unwrap()[sid].worker.is_finished())
            };
            stop(&id)?;
            let resume=||rpc(r,"codex_resume",json!({"id":id,"generation":1}));
            let b=launch(&h,"b")?;
            wait(||h.tmp.path().join("sent-b").exists())?;
            assert!(resume().unwrap_err().to_string().contains("Cuota"));
            stop(&b)?;
            let a=h.tmp.path().join("data/a");
            let old=a.with_extension("old");
            fs::rename(&a,&old)?;
            fs::create_dir(&a)?;
            assert!(resume().unwrap_err().to_string().contains("carpeta original"));
            fs::remove_dir(&a)?;
            fs::rename(old,a)?;
            resume()?;
            wait(||ready() || r.codex_jobs.lock().unwrap()[&id].worker.is_finished())?;
            assert!(ready(),"{}",r.db.lock().unwrap().session(&id)?.unwrap()["detail"]["reason"]);
            Ok(())
        }
        #[test]
        fn launch_worker_wrong_process_cwd_denies_thread()->Result<()>{
            let h=start(false)?;
            fs::write(h.tmp.path().join("chdir"),"")?;
            let id=launch(&h,"a")?;
            wait(||h.runner.codex_jobs.lock().unwrap()[&id].worker.is_finished())?;
            assert!(!h.tmp.path().join("thread-request").exists());
            let session=h.runner.db.lock().unwrap().session(&id)?.unwrap();
            assert_eq!(session["detail"]["reason"],"Codex cambió de carpeta");
            Ok(())
        }
        #[test]
        fn launch_worker_transient_swap_denies_turn()->Result<()>{
            let h=start(false)?;
            fs::write(h.tmp.path().join("swap"),"")?;
            let id=launch(&h,"a")?;
            wait(||h.runner.codex_jobs.lock().unwrap()[&id].worker.is_finished())?;
            assert!(h.tmp.path().join("swapped").exists());
            assert!(!h.tmp.path().join("sent-a").exists());
            let session=h.runner.db.lock().unwrap().session(&id)?.unwrap();
            assert!(session["detail"]["reason"].as_str().unwrap_or_default().contains("Cambió la ruta"));
            Ok(())
        }
    }
}
