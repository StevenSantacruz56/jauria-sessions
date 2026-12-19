use std::{io::{BufReader,BufRead,Read,Write},os::unix::{net::UnixStream,fs::{OpenOptionsExt,MetadataExt}},fs::OpenOptions,time::Duration};
use anyhow::{Context,Result,ensure};
use serde_json::{json,Value};
fn handle() -> Result<Value> {
    let path=std::env::var_os("JAURIA_SESIONES_HANDLE").context("Canal ausente")?;
    let file=OpenOptions::new().read(true).custom_flags(libc::O_NOFOLLOW|libc::O_NONBLOCK).open(path)?;
    let meta=file.metadata()?;
    ensure!(meta.is_file() && meta.nlink()==1 && meta.mode()&0o077==0 && meta.uid()==unsafe{libc::geteuid()},"Canal inválido");
    let handle:Value=serde_json::from_reader(file.take(4096))?;
    Ok(handle)
}
pub fn child()->bool{handle().is_ok_and(|v|v["child"]==true)}
pub fn request(op:&str,args:Value) -> Result<Value> {
    let handle=handle()?;
    ensure!((handle["child"]==true)==(op=="orchestration_report"),"Canal incorrecto");
    let mut stream=UnixStream::connect(handle["socket"].as_str().context("Canal ausente")?)?;
    stream.set_write_timeout(Some(Duration::from_secs(2)))?;
    let timeout=if op=="orchestration_wait"{args["timeoutMs"].as_u64().unwrap_or(0).min(30000)}else{0};
    stream.set_read_timeout(Some(Duration::from_millis(10000+timeout)))?;
    writeln!(stream,"{}",json!({"credential":handle["credential"],"op":op,"args":args}))?;
    let mut line=Vec::new();
    BufReader::new(stream.take(1024*1024)).read_until(b'\n',&mut line)?;
    ensure!(line.last()==Some(&b'\n'),"Respuesta incompleta");
    let reply:Value=serde_json::from_slice(&line)?;
    ensure!(reply.is_object(),"Operación rechazada");
    Ok(reply)
}
