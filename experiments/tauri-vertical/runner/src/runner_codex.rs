//! Admission and durable intent for owned app-server connections.
use super::*;
use crate::{codex_store as ledger,codex_runtime::{self,Control,Intent}};

impl Runner {
    pub(super) fn codex_request(self:&Arc<Self>,op:&str,args:&Value)->Result<Value>{
        let id=args["id"].as_str().context("Falta sesión")?;validate_id(id)?;
        if op=="codex_state" {let db=self.db.lock().unwrap();let mut result=ledger::summary(&db.0,id)?;let session=db.session(id)?.context("Sesión desconocida")?;drop(db);let jobs=self.codex_jobs.lock().unwrap();result["acceptingTurns"]=json!(result["status"]=="idle" && jobs.get(id).is_some_and(|job|job.control.generation==result["generation"].as_i64().unwrap_or(0) && !job.worker.is_finished() && !job.control.stop.load(Ordering::Acquire) && job.control.ready.load(Ordering::Acquire)));result["connectionStatus"]=session["status"].clone();result["connectionDetail"]=session["detail"].clone();return Ok(result);}
        if op=="codex_command" {
            let db=self.db.lock().unwrap();let cid=args["commandId"].as_str().context("Falta comando")?;
            let exists:bool=db.0.query_row("SELECT EXISTS(SELECT 1 FROM provider_commands WHERE id=?)",[cid],|r|r.get(0))?;
            let session=ledger::get_session(&db.0,id)?;
            if !exists{return Ok(json!({"observed":false,"shouldSend":false,"currentGeneration":session["generation"],"connectionStatus":db.session(id)?.context("Sesión desconocida")?["status"]}));}
            let input=json!({"commandId":args["commandId"],"sessionId":id,"turnId":args["turnId"],"attemptId":args["attemptId"],"generation":args["generation"],"prompt":args["prompt"]});
            // Existing immutable command is verified by digest. This branch can
            // never create a missing command or authorize provider delivery.
            let command=ledger::start_turn(&db.0,&input)?;
            let turn=ledger::get_turn(&db.0,args["turnId"].as_str().context("Falta turno")?)?;
            return Ok(json!({"observed":true,"sessionId":id,"turnId":args["turnId"],"attemptId":args["attemptId"],"generation":args["generation"],"shouldSend":false,"delivery":"recorded_without_resend","commandState":command["state"],"turnStatus":turn["status"],"nativeTurnId":turn["nativeTurnId"]}));
        }
        if op=="codex_request" {
            let request=ledger::get_request(&self.db.lock().unwrap().0,args["requestId"].as_str().context("Falta permiso")?)?;
            ensure!(request["sessionId"]==id,"El permiso pertenece a otra sesión");return Ok(request);
        }
        if matches!(op,"start_codex"|"codex_resume"){
            let _workspace=self.workspace_mutations.try_lock().map_err(|_|anyhow::anyhow!("Hay otra apertura de sesión en curso; consulta su estado"))?;
            ensure!(!self.quitting.load(Ordering::Acquire),"runner is shutting down");
            if op=="codex_resume" {
                let current=ledger::get_session(&self.db.lock().unwrap().0,id)?;
                ensure!(current["generation"]==args["generation"],"La conexión cambió; consulta el estado antes de reconectar");
                let thread=current["nativeThreadId"].as_str().filter(|id|!id.is_empty()).context("Falta el hilo nativo de Codex")?;
                if let Some(previous)=self.codex_jobs.lock().unwrap().get(id).and_then(|job|job.control.thread.get()) {
                    ensure!(previous==thread,"Cambió el hilo nativo de Codex");
                }
                let has_turn:bool=self.db.lock().unwrap().0.query_row("SELECT EXISTS(SELECT 1 FROM model_turns WHERE session_id=? AND native_turn_id IS NOT NULL)",[id],|r|r.get(0))?;
                ensure!(has_turn,"Esta conversación no tiene turnos nativos registrados para reanudar. Abre una sesión nueva; no se sustituye el hilo automáticamente.");
                if self.codex_jobs.lock().unwrap().get(id).is_some_and(|job|!job.worker.is_finished()) {
                    ensure!(current["status"]=="interrupted","Detén la conexión antes de reanudarla");
                    self.stop_codex(id,current["generation"].as_i64().context("Generación inválida")?)?;
                }
                // stop_codex above takes and releases `mutations` itself. From here
                // the final-state read, its validation and the relaunch (which writes
                // `starting`) hold the gate the automatic purge takes per victim, so
                // the purge cannot delete this session's output in between.
                let _guard=self.mutations.lock().unwrap();
                ensure!(!self.quitting.load(Ordering::Acquire),"runner is shutting down");
                let session=self.db.lock().unwrap().session(id)?.context("Sesión desconocida")?;
                ensure!(session["codex"]["nativeThreadId"]==thread,"Cambió el hilo nativo de Codex");
                ensure!(matches!(session["status"].as_str(),Some("exited"|"stopped"|"failed"|"interrupted"|"released")),"Inspecciona y libera la sesión incierta antes de reanudar");
                #[cfg(test)]
                if let Some(hook)=&*self.test_hooks.resume_validated.lock().unwrap() { hook()?; }
                return self.launch_codex(id,&session,Some(current["generation"].as_i64().context("Generación inválida")?),None);
            }
            let _guard=self.mutations.lock().unwrap();
            return self.launch_codex(id,args,None,None);
        }
        let _guard=self.mutations.lock().unwrap();
        ensure!(!self.quitting.load(Ordering::Acquire),"runner is shutting down");
        if op=="codex_turn" {
            let input=json!({"commandId":args["commandId"],"sessionId":id,"turnId":args["turnId"],"attemptId":args["attemptId"],"generation":args["generation"],"prompt":args["prompt"]});
            let cid=args["commandId"].as_str().context("Falta comando")?;
            let duplicate:bool=self.db.lock().unwrap().0.query_row("SELECT EXISTS(SELECT 1 FROM provider_commands WHERE id=?)",[cid],|r|r.get(0))?;
            if duplicate {
                let db=self.db.lock().unwrap();let command=ledger::start_turn(&db.0,&input)?;let turn=ledger::get_turn(&db.0,args["turnId"].as_str().context("Falta turno")?)?;
                return Ok(json!({"sessionId":id,"turnId":args["turnId"],"attemptId":args["attemptId"],"generation":args["generation"],"shouldSend":false,"delivery":"recorded_without_resend","commandState":command["state"],"turnStatus":turn["status"],"nativeTurnId":turn["nativeTurnId"]}));
            }
            let control=self.codex_control(id,args["generation"].as_i64().context("Generación inválida")?)?;
            let mut db=self.db.lock().unwrap();db.ensure_capacity()?;
            ensure!(db.session(id)?.is_some_and(|s|s["status"]=="running"),"La conexión aún no está lista");
            ensure!(ledger::get_session(&db.0,id)?["status"]=="idle","La conversación no está disponible. Si se interrumpió, detén y reanuda la conexión antes de enviar otra instrucción.");
            ensure!(control.ready.compare_exchange(true,false,Ordering::AcqRel,Ordering::Acquire).is_ok(),"Codex aún confirma el turno anterior; espera su estado nativo");
            let claim=match ledger::start_turn(&db.0,&input){Ok(value)=>value["result"].clone(),Err(error)=>{if !control.stop.load(Ordering::Acquire){control.ready.store(true,Ordering::Release);}return Err(error);}};
            let event=json!({"method":"userPrompt","params":{"text":args["prompt"]},"turnId":args["turnId"],"attemptId":args["attemptId"],"generation":args["generation"]});
            let logged=db.provider_event(id,&event);
            if logged.as_ref().err().is_some_and(|e|Store::history_error_reason(e)=="quota") {self.retention.pressure();}
            drop(db);
            if logged.is_err() || control.tx.try_send(Intent::Start{claim:claim.clone(),prompt:args["prompt"].as_str().context("Prompt inválido")?.to_owned(),command_id:cid.to_owned()}).is_err() {
                let db=self.db.lock().unwrap();let mut finish=claim.clone();finish.as_object_mut().unwrap().remove("shouldSend");finish["status"]=json!("failed");finish["nativeTurnId"]=Value::Null;
                ledger::finish_turn(&db.0,&finish)?;
                ledger::finish_command(&db.0,&json!({"commandId":cid,"result":{"delivery":"not_sent"}}))?;
                if !control.stop.load(Ordering::Acquire){control.ready.store(true,Ordering::Release);}
                bail!("El mensaje no se envió. El intento queda registrado; conserva el texto para una acción nueva.");
            }
            let mut result=claim;result["shouldSend"]=json!(false);result["delivery"]=json!("queued_once");return Ok(result);
        }
        let generation=args["generation"].as_i64().context("Generación inválida")?;
        let control=self.codex_control(id,generation)?;
        if op=="codex_interrupt" {
            let identity=json!({"sessionId":id,"turnId":args["turnId"],"attemptId":args["attemptId"],"generation":generation});
            let mut result=ledger::cancel_turn(&self.db.lock().unwrap().0,&identity)?;
            if result["shouldSend"]==true && control.tx.try_send(Intent::Interrupt{identity}).is_err(){control.stop.store(true,Ordering::Release);bail!("Interrupción sin confirmar; se solicita detener la conexión propia");}
            result["shouldSend"]=json!(false);return Ok(result);
        }
        ensure!(op=="codex_permission","Operación Codex desconocida");
        let db=self.db.lock().unwrap();let request=ledger::get_request(&db.0,args["requestId"].as_str().context("Falta permiso")?)?;
        ensure!(request["sessionId"]==id && request["generation"]==generation,"Permiso de otra conexión");
        let decision=args["decision"].as_str().context("Decisión inválida")?;
        if decision=="accept" {
            ensure!(args["nativeConfirmed"]==true,"La aprobación requiere confirmación nativa");
            let incoming=crate::codex_protocol::Incoming::Request{id:match &request["nativeRpcId"]{Value::String(s)=>crate::codex_protocol::RpcId::String(s.clone()),v=>crate::codex_protocol::RpcId::Number(v.as_u64().context("ID nativo inválido")?)},method:request["method"].as_str().context("Método inválido")?.to_owned(),params:request["payload"]["params"].clone()};
            let approval=crate::codex_protocol::parse_approval(&incoming)?;
            crate::codex_protocol::command_accept_reply(&approval,approval.scope().context("Alcance no compatible")?)?;
        }
        let identity=json!({"id":request["id"],"sessionId":id,"turnId":request["turnId"],"attemptId":request["attemptId"],"generation":generation,"nativeRpcId":request["nativeRpcId"],"decision":decision});
        let mut result=ledger::answer_permission(&db.0,&identity)?;drop(db);
        if result["shouldSend"]==true && control.tx.try_send(Intent::Permission{request,decision:decision.to_owned()}).is_err(){control.stop.store(true,Ordering::Release);bail!("Respuesta sin confirmar; la aprobación no se reenvía");}
        result["shouldSend"]=json!(false);Ok(result)
    }

    fn codex_control(&self,id:&str,generation:i64)->Result<Control>{
        let jobs=self.codex_jobs.lock().unwrap();let job=jobs.get(id).context("La conexión no está bajo custodia de este runner; no se reenvía la instrucción")?;
        ensure!(!job.worker.is_finished() && job.control.generation==generation && !job.control.stop.load(Ordering::Acquire),"La conexión cambió o se está cerrando");
        Ok(job.control.clone())
    }
    pub(super) fn stop_codex(&self,id:&str,generation:i64)->Result<Value>{
        {
            let _guard=self.mutations.lock().unwrap();
            let stored=self.db.lock().unwrap().session(id)?.context("Sesión desconocida")?;
            ensure!(stored["codex"]["generation"]==generation,"La conexión cambió; la detención no se aplica a otra generación");
            if let Some(pulso)=&self.pulso {let _=pulso.revoke_session(id);}
            let jobs=self.codex_jobs.lock().unwrap();
            if let Some(job)=jobs.get(id){ensure!(job.control.generation==generation,"La conexión cambió");self.attention.stop_requested(id);job.control.request_stop(codex_runtime::STOP_USER);}
            else {ensure!(matches!(stored["status"].as_str(),Some("exited"|"stopped"|"failed"|"interrupted"|"released")),"Sesión sin custodia; no se envían señales");return Ok(stored);}
        }
        let until=Instant::now()+Duration::from_secs(10);
        loop {
            let jobs=self.codex_jobs.lock().unwrap();
            if let Some(job)=jobs.get(id){ensure!(job.control.generation==generation,"La conexión cambió tras la solicitud; consulta el estado actual");}
            let worker_done=jobs.get(id).is_some_and(|job|job.worker.is_finished());
            drop(jobs);
            let stored=self.db.lock().unwrap().session(id)?.context("Sesión desconocida")?;
            ensure!(stored["codex"]["generation"]==generation,"La conexión cambió tras la solicitud; consulta el estado actual");
            if worker_done || !matches!(stored["status"].as_str(),Some("starting"|"running")){return Ok(stored);}
            ensure!(Instant::now()<until,"Detención solicitada; espera y consulta el estado antes de liberar");thread::sleep(Duration::from_millis(10));
        }
    }
    /// Caller owns workspace -> mutations through registration, never execution.
    pub(super) fn launch_codex(self:&Arc<Self>,id:&str,args:&Value,resume:Option<i64>,initial:Option<runner_launch::Initial>)->Result<Value>{
        ensure!(!self.quitting.load(Ordering::Acquire),"runner is shutting down");
        if resume.is_none(){if let Some(old)=self.db.lock().unwrap().session(id)?{ensure!(old["kind"]=="codex" && old["transport"]=="app-server" && old["title"]==args["title"] && old["cwd"]==args["cwd"],"El ID tiene otro contenido");return Ok(old);}}
        let cwd=fs::canonicalize(args["cwd"].as_str().context("Selecciona una carpeta")?)?;
        ensure!(cwd.is_dir() && cwd.to_str()==args["cwd"].as_str(),"Selecciona una carpeta canónica existente");
        let db=self.db.lock().unwrap();
        let links=crate::orchestration_store::links(&db.0)?;
        let parent=initial.as_ref().map(|i|i.parent()).or_else(||links.iter().find(|l|l["id"]==id).and_then(|l|l["parentId"].as_str()));
        let child=parent.is_some();
        drop(db);
        let resumed=if let (Some(parent),None)=(parent,initial.as_ref()){
            ensure!(resume.is_some(),"La hija ya está vinculada");
            let active_limit=self.authority.lock().unwrap().active_limit(parent);
            let db=self.db.lock().unwrap();
            Some(crate::orchestration::resume_directory(&db.0,&self.data_dir,id,&cwd,self.settings.limit(),active_limit)?)
        }else{None};
        let workspace=if let Some(dir)=initial.as_ref().map(|i|&i.directory).or(resumed.as_ref()){
            inspect_git(&cwd,Some(dir))?.unwrap_or_else(||cwd.clone())
        }else{workspace_for(&cwd)?};
        let db=self.db.lock().unwrap();
        let others=db.sessions_with_live(&self.terminal_streams.sessions())?.into_iter().filter(|s|s["id"]!=id).collect::<Vec<_>>();
        if !child {self.admissions.lock().unwrap().verify(&self.data_dir,id,false)?;}
        // A confirmed family may share its worktree. All unrelated writers
        // and verification jobs retain their original exclusion.
        let unrelated=others.iter().filter(|s|{
            let Some(sid)=s["id"].as_str() else{return true};
            let root=links.iter().find(|l|l["id"]==sid).and_then(|l|l["parentId"].as_str()).unwrap_or(sid);
            s["status"]=="needs_attention" || root!=parent.unwrap_or(id)
        }).cloned().collect::<Vec<_>>();
        ensure_workspace_available(&workspace,&unrelated)?;crate::legacy_tasks::ensure_no_live_verification(&db.0,&workspace)?;db.ensure_capacity()?;
        ensure!(occupied_slots(&others)<self.settings.limit(),"concurrency limit is {}",self.settings.limit());drop(db);
        let size=dimensions(args)?;let title=args["title"].as_str().context("Falta título")?;ensure!(title.len()<=512,"Título demasiado largo");
        let attached=if resume.is_none(){
            let session=json!({"id":id,"kind":"codex","title":title,"status":"starting","pid":null,"rows":size.rows,"cols":size.cols,"cwd":cwd,"workspace":workspace});
            match &initial {
                Some(i)=>i.insert(&session)?,
                None=>self.db.lock().unwrap().insert_codex(&session)?,
            }
        }else{
            let mut db=self.db.lock().unwrap();
            db.restarting(id)?;
            match ledger::attach_session(&db.0,&json!({"sessionId":id,"expectedGeneration":resume.unwrap(),"nativeThreadId":null})){
                Ok(v) if v["nativeThreadId"]==args["codex"]["nativeThreadId"]=>v,
                Ok(_)=>{
                    db.state(id,"failed",json!({"reason":"Codex thread changed before spawn"}))?;
                    bail!("Cambió el hilo nativo de Codex");
                }
                Err(e)=>{db.state(id,"failed",json!({"reason":"Structured connection admission failed before spawn"}))?;return Err(e);}
            }
        };
        let db=self.db.lock().unwrap();
        self.admissions.lock().unwrap().admit(&db.0,&self.data_dir,id,None)?;
        if initial.is_some(){db.0.execute("UPDATE orchestration_launches SET state='starting',updated_at=unixepoch() WHERE child_id=? AND state='reserved'",[id])?;}
        let generation=attached["generation"].as_i64().context("Generación inválida")?;drop(db);
        let pulso_mcp=if !child && self.settings.pulso_auto_access() {
            if let Some(service)=self.pulso.as_ref().filter(|service|service.available()) {
                let session=self.db.lock().unwrap().session(id)?.context("Sesión desconocida")?;
                let grant_result=if resume.is_some() {service.auto_grant_resume(&session)} else {service.auto_grant(&session)};
                if let Err(error)=grant_result {
                    self.db.lock().unwrap().state(id,"failed",json!({"reason":"No se pudo preparar Pulso para Codex"}))?;
                    return Err(error.context("No se pudo preparar Pulso para Codex"));
                }
                Some(crate::pulso_mcp_config::PulsoMcp::new(std::env::current_exe()?,self.data_dir.join("pulso-grants").join(format!("{id}.json")))?)
            }else{None}
        }else{None};
        self.expire_orchestration(id);
        let done=Arc::new(AtomicBool::new(false));
        let (mut control,rx)=codex_runtime::channel(generation);
        control.orchestrated_child=child;
        control.mailbox=initial.as_ref().map(|i|orchestration_queue::Mailbox::new(self,id,i.scope.clone()));
        #[cfg(test)]
        if self.test_provider.is_none() && let Some(i)=initial {
            ensure!(pulso_mcp.is_none(),"La hija heredó un canal");
            self.pending_launches.lock().unwrap().push(i);
            return self.db.lock().unwrap().session(id)?.context("Hija ausente")
        }
        let channel=if child && control.mailbox.is_none(){None}else{
            let c=match self.channel(id,generation,done.clone(),control.mailbox.clone()){
                Ok(c)=>c,Err(e)=>{self.db.lock().unwrap().state(id,"failed",json!({"reason":"Canal MCP no disponible"}))?;return Err(e)}
            };
            control.channel_epoch=Some(self.authority.lock().unwrap().epoch(id)+1);
            Some(c)
        };
        if let Some(thread)=attached["nativeThreadId"].as_str().filter(|s|!s.is_empty()){
            control.thread.get_or_init(||thread.to_owned());
        }
        let worker_control=Control{attention:Some(self.attention.clone()),retention:Some(self.retention.clone()),..control.clone()};
        let owner=self.clone();let sid=id.to_owned();
        let root=cwd.clone();
        let worker_done=done.clone();
        #[cfg(test)]
        let provider=self.test_provider.clone();
        let worker=thread::Builder::new().name("jauria-codex".into()).spawn(move||{
            #[cfg(test)]
            crate::codex_transport::TEST_PROVIDER.set(provider);
            let result=std::panic::catch_unwind(std::panic::AssertUnwindSafe(||codex_runtime::run(owner.db.clone(),owner.mutations.clone(),worker_control,rx,sid.clone(),cwd,pulso_mcp,channel,initial,resumed)));
            if let Some(pulso)=&owner.pulso {let _=pulso.revoke_session(&sid);}
            if !matches!(result,Ok(Ok(()))){
                let mut db=owner.db.lock().unwrap();
                if db.session(&sid).is_ok_and(|s|s.is_some_and(|s|!matches!(s["status"].as_str(),Some("exited"|"stopped"|"failed"|"interrupted"|"released"|"needs_attention")))){
                    if db.state(&sid,"needs_attention",json!({"reason":"Codex connection ended without confirmed completion; no prompt resend"})).is_err(){owner.quitting.store(true,Ordering::Release);}
                }
            }
            // Its persisted end (final or not) may make room for automatic retention.
            // Done first: the pass this wakes must not count this worker as live.
            if child {let _=crate::orchestration_store::reconcile(&owner.db.lock().unwrap().0,Some(&sid),true);}
            worker_done.store(true,Ordering::Release);
            owner.expire_orchestration(&sid);
            // Children have no grant to expire. Publish their final receipt and queue suspension.
            if child { owner.admissions.lock().unwrap().revision+=1; }
            owner.retention.finished();
        });
        let worker=match worker{Ok(worker)=>worker,Err(e)=>{done.store(true,Ordering::Release);self.db.lock().unwrap().state(id,"failed",json!({"reason":"Connection worker not started"}))?;return Err(e.into());}};
        self.codex_jobs.lock().unwrap().insert(id.to_owned(),CodexJob{root,control,worker,done});
        self.db.lock().unwrap().session(id)?.context("Sesión desconocida")
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]fn first_submission_returns_root_identity_and_queue_rejection_settles_not_sent()->Result<()>{
        for full in [false,true]{
            let tmp=tempfile::tempdir_in("/tmp")?;fs::set_permissions(tmp.path(),fs::Permissions::from_mode(0o700))?;
            let r=Arc::new(Runner::open(tmp.path().join("data"),tmp.path().join("sock"),tmp.path().join("token"))?);
            {let mut db=r.db.lock().unwrap();db.insert_codex(&json!({"id":"query","title":"query","kind":"codex","cwd":tmp.path(),"status":"running","rows":24,"cols":80}))?;ledger::bind_thread(&db.0,"query",1,"thread")?;}
            let (control,rx)=codex_runtime::channel(1);control.ready.store(true,Ordering::Release);
            if full{for _ in 0..32{control.tx.try_send(Intent::Interrupt{identity:Value::Null}).unwrap();}}
            let (tx,end)=std::sync::mpsc::channel();let worker=thread::spawn(move||{let _=end.recv();});
            r.codex_jobs.lock().unwrap().insert("query".into(),CodexJob{root:tmp.path().into(),control:control.clone(),worker,done:Default::default()});
            let checked=(||->Result<()>{
                let result=r.codex_request("codex_turn",&json!({"id":"query","commandId":"c","turnId":"t","attemptId":"a","generation":1,"prompt":"fixture"}));
                if full{
                    assert!(result.unwrap_err().to_string().contains("no se envió"));assert!(control.ready.load(Ordering::Acquire));
                    let db=r.db.lock().unwrap();assert_eq!(ledger::get_session(&db.0,"query")?["status"],"idle");assert_eq!(ledger::get_command(&db.0,"c")?["result"]["delivery"],"not_sent");
                }else{
                    let result=result?;assert_eq!(result["sessionId"],"query");assert_eq!(result["turnId"],"t");assert_eq!(result["attemptId"],"a");assert_eq!(result["generation"],1);assert_eq!(result["shouldSend"],false);
                    assert!(matches!(rx.try_recv().unwrap(),Intent::Start{..}));
                }Ok(())
            })();tx.send(()).unwrap();r.codex_jobs.lock().unwrap().remove("query").unwrap().worker.join().unwrap();checked?;
        }Ok(())
    }
    #[test]fn interrupted_ledger_rejects_new_instruction_without_consuming_ready_or_claim()->Result<()>{
        let tmp=tempfile::tempdir_in("/tmp")?;fs::set_permissions(tmp.path(),fs::Permissions::from_mode(0o700))?;
        let r=Arc::new(Runner::open(tmp.path().join("data"),tmp.path().join("sock"),tmp.path().join("token"))?);
        {let mut db=r.db.lock().unwrap();db.insert_codex(&json!({"id":"query","title":"query","kind":"codex","cwd":tmp.path(),"status":"running","rows":24,"cols":80}))?;
        ledger::bind_thread(&db.0,"query",1,"native-thread")?;
        let claim=ledger::start_turn(&db.0,&json!({"sessionId":"query","commandId":"first","turnId":"first-turn","attemptId":"first-attempt","generation":1,"prompt":"first"}))?;
        let mut end=claim["result"].clone();end["status"]=json!("interrupted");end["nativeTurnId"]=json!("native-turn");ledger::finish_turn(&db.0,&end)?;}
        let (control,_rx)=codex_runtime::channel(1);control.ready.store(true,Ordering::Release);
        let (tx,rx)=std::sync::mpsc::channel();let worker=thread::spawn(move||{let _=rx.recv();});
        r.codex_jobs.lock().unwrap().insert("query".into(),CodexJob{root:tmp.path().into(),control:control.clone(),worker,done:Default::default()});
        let result=(||->Result<()>{
            assert_eq!(r.codex_request("codex_state",&json!({"id":"query"}))?["acceptingTurns"],false);
            let error=r.codex_request("codex_turn",&json!({"id":"query","commandId":"second","turnId":"second-turn","attemptId":"second-attempt","generation":1,"prompt":"must not send"})).unwrap_err();
            assert!(error.to_string().contains("detén y reanuda"));assert!(control.ready.load(Ordering::Acquire));
            assert_eq!(r.db.lock().unwrap().0.query_row("SELECT count(*) FROM provider_commands",[],|row|row.get::<_,i64>(0))?,1);Ok(())
        })();tx.send(()).unwrap();r.codex_jobs.lock().unwrap().remove("query").unwrap().worker.join().unwrap();result
    }
    /// S2 for structured Codex: a worker that ends as `codex_runtime::run` does
    /// (resolve_stop, then finish). It ends when told to (`natural`) or when it
    /// sees the stop flag, then waits `pending` first: a stop accepted but not
    /// yet effective, so a second stop can race it.
    fn structured(r:&Arc<Runner>,tmp:&tempfile::TempDir,id:&str,pending:Duration)->Result<(Control,std::sync::mpsc::Sender<()>)>{
        {let mut db=r.db.lock().unwrap();db.insert_codex(&json!({"id":id,"title":id,"kind":"codex","cwd":tmp.path(),"status":"running","rows":24,"cols":80}))?;ledger::bind_thread(&db.0,id,1,"native-thread")?;}
        let (mut control,_rx)=codex_runtime::channel(1);control.attention=Some(r.attention.clone());
        r.attention.pty(id,&[(crate::agent_signals::Signal::State(crate::agent_signals::Declared::Blocked),None)]);
        let (natural,end)=std::sync::mpsc::channel::<()>();
        let (worker_control,db,sid)=(control.clone(),r.db.clone(),id.to_owned());
        let worker=thread::spawn(move||{
            loop { if worker_control.stop.load(Ordering::Acquire) {thread::sleep(pending);break;} if end.try_recv().is_ok() {break;} thread::sleep(Duration::from_millis(2)); }
            let cause=worker_control.resolve_stop();
            codex_runtime::finish(&db,&worker_control,&sid,None,true,false,cause).unwrap();
        });
        r.codex_jobs.lock().unwrap().insert(id.into(),CodexJob{root:tmp.path().into(),control:control.clone(),worker,done:Default::default()});
        Ok((control,natural))
    }
    fn end_of(r:&Arc<Runner>,id:&str)->Value { r.db.lock().unwrap().session(id).unwrap().unwrap() }
    fn pending(r:&Arc<Runner>,id:&str)->Vec<String> {
        r.attention.snapshot(id).map(|v|v["pending"].as_object().map(|p|p.keys().cloned().collect()).unwrap_or_default()).unwrap_or_default()
    }
    fn wait_cause(c:&Control,cause:u8){let until=Instant::now()+Duration::from_secs(5);while c.stop_cause.load(Ordering::Acquire)!=cause{assert!(Instant::now()<until,"stop not accepted");thread::sleep(Duration::from_millis(2));}}
    fn runner()->Result<(tempfile::TempDir,Arc<Runner>)>{
        let tmp=tempfile::tempdir_in("/tmp")?;fs::set_permissions(tmp.path(),fs::Permissions::from_mode(0o700))?;
        let r=Arc::new(Runner::open(tmp.path().join("data"),tmp.path().join("sock"),tmp.path().join("token"))?);Ok((tmp,r))
    }

    #[test]fn structured_terminar_then_shutdown_stays_stopped_without_ended()->Result<()>{
        let (tmp,r)=runner()?;
        let (control,_natural)=structured(&r,&tmp,"cx",Duration::from_millis(200))?;
        let stopper=r.clone();let terminar=thread::spawn(move||stopper.stop_codex("cx",1));
        wait_cause(&control,codex_runtime::STOP_USER);
        r.cleanup_owned();
        terminar.join().unwrap()?;
        let row=end_of(&r,"cx");
        assert_eq!(row["status"],"stopped");assert!(row["detail"].get("cause").is_none(),"{row}");
        assert!(pending(&r,"cx").is_empty(),"{:?}",pending(&r,"cx"));
        Ok(())
    }
    #[test]fn structured_shutdown_then_terminar_is_interrupted_by_shutdown_without_ended()->Result<()>{
        let (tmp,r)=runner()?;
        let (control,_natural)=structured(&r,&tmp,"cx",Duration::from_millis(200))?;
        let closer=r.clone();let shutdown=thread::spawn(move||closer.cleanup_owned());
        wait_cause(&control,codex_runtime::STOP_SHUTDOWN);
        // A Terminar that had already passed its checks: what stop_codex does.
        r.attention.stop_requested("cx");control.request_stop(codex_runtime::STOP_USER);
        shutdown.join().unwrap();
        let row=end_of(&r,"cx");
        assert_eq!((row["status"].as_str(),row["detail"]["cause"].as_str()),(Some("interrupted"),Some("shutdown")));
        assert!(pending(&r,"cx").is_empty(),"no «terminó» and no «needs»: {:?}",pending(&r,"cx"));
        Ok(())
    }
    #[test]fn structured_shutdown_of_a_live_connection_is_interrupted()->Result<()>{
        let (tmp,r)=runner()?;
        structured(&r,&tmp,"cx",Duration::ZERO)?;
        r.cleanup_owned();
        let row=end_of(&r,"cx");
        assert_eq!((row["status"].as_str(),row["detail"]["cause"].as_str()),(Some("interrupted"),Some("shutdown")));
        assert!(pending(&r,"cx").is_empty(),"{:?}",pending(&r,"cx"));
        // Resumable: codex_resume accepts an interrupted session as final.
        assert!(crate::storage::final_status("interrupted"));
        Ok(())
    }
    #[test]fn structured_end_of_its_own_before_the_shutdown_keeps_exited()->Result<()>{
        let (tmp,r)=runner()?;
        let (control,natural)=structured(&r,&tmp,"cx",Duration::ZERO)?;
        natural.send(())?;
        let until=Instant::now()+Duration::from_secs(5);
        while end_of(&r,"cx")["status"]=="running" {assert!(Instant::now()<until);thread::sleep(Duration::from_millis(2));}
        r.cleanup_owned();
        assert_eq!(control.stop_cause.load(Ordering::Acquire),codex_runtime::STOP_CLOSED,"the late stop was not accepted");
        assert_eq!(end_of(&r,"cx")["status"],"exited");
        assert_eq!(pending(&r,"cx").iter().filter(|k|*k=="ended").count(),1,"an end of its own is news");
        Ok(())
    }
    /// CI flake of structured_terminar_then_shutdown_stays_stopped_without_ended:
    /// the attention writer flushed (250 ms) while the worker finished (200 ms
    /// after the stop). An end that meets another writer of the profile waits
    /// for it and still persists its final status.
    #[test]fn structured_finish_waits_for_another_writer_of_the_profile()->Result<()>{
        let (tmp,r)=runner()?;
        {let mut db=r.db.lock().unwrap();db.insert_codex(&json!({"id":"cx","title":"cx","kind":"codex","cwd":tmp.path(),"status":"running","rows":24,"cols":80}))?;ledger::bind_thread(&db.0,"cx",1,"native-thread")?;}
        let (control,_rx)=codex_runtime::channel(1);
        let blocker=rusqlite::Connection::open(r.data_dir.join("runner.sqlite"))?;blocker.execute_batch("BEGIN IMMEDIATE")?;
        let release=thread::spawn(move||{thread::sleep(Duration::from_millis(150));blocker.execute_batch("COMMIT").unwrap();});
        let ended=codex_runtime::finish(&r.db,&control,"cx",None,true,false,codex_runtime::STOP_USER);
        release.join().unwrap();
        assert_eq!(ended?,"stopped");
        assert_eq!(end_of(&r,"cx")["status"],"stopped");
        assert_eq!(ledger::get_session(&r.db.lock().unwrap().0,"cx")?["status"],"closed");
        Ok(())
    }
    #[test]fn structured_stop_causes_first_accepted_wins_and_close_fences_late_stops(){
        let (c,_rx)=codex_runtime::channel(1);
        c.request_stop(codex_runtime::STOP_SHUTDOWN);c.request_stop(codex_runtime::STOP_USER);
        assert_eq!(c.resolve_stop(),codex_runtime::STOP_SHUTDOWN,"a pending shutdown stop is the cause even if the work then ends");
        let (c,_rx)=codex_runtime::channel(1);
        assert_eq!(c.resolve_stop(),codex_runtime::STOP_NONE);
        c.request_stop(codex_runtime::STOP_SHUTDOWN);
        assert!(c.stop.load(Ordering::Acquire));
        assert_eq!(c.stop_cause.load(Ordering::Acquire),codex_runtime::STOP_CLOSED);
        // The flag alone (unconfirmed interrupt or answer) still ends `stopped`.
        let (c,_rx)=codex_runtime::channel(1);
        c.stop.store(true,Ordering::Release);
        assert_eq!(c.resolve_stop(),codex_runtime::STOP_FLAG);
    }
    #[test]fn querying_an_unobserved_command_has_no_start_or_ledger_effect()->Result<()>{
        let tmp=tempfile::tempdir_in("/tmp")?;fs::set_permissions(tmp.path(),fs::Permissions::from_mode(0o700))?;
        let r=Arc::new(Runner::open(tmp.path().join("data"),tmp.path().join("sock"),tmp.path().join("token"))?);
        r.db.lock().unwrap().insert_codex(&json!({"id":"query","title":"query","kind":"codex","cwd":tmp.path(),"status":"starting","rows":24,"cols":80}))?;
        let args=json!({"id":"query","commandId":"command","turnId":"turn","attemptId":"attempt","generation":1,"prompt":"must never be sent"});
        for _ in 0..2 {let result=r.codex_request("codex_command",&args)?;assert_eq!(result["observed"],false);assert_eq!(result["shouldSend"],false);}
        let db=r.db.lock().unwrap();for table in ["provider_commands","model_turns","model_attempts"]{
            let count:i64=db.0.query_row(&format!("SELECT count(*) FROM {table}"),[],|row|row.get(0))?;assert_eq!(count,0);
        }
        assert!(r.codex_jobs.lock().unwrap().is_empty());Ok(())
    }
}
