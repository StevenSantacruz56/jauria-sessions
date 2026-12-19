//! Stdio only. No runner_request, shell, approval or arbitrary operation forwarding.
use anyhow::{Result,ensure};
use serde_json::{Value,json};
use std::io::{self,BufRead,BufReader,Read,Write};
const MAX_LINE:u64=128*1024;
const VERSION:&str="2025-11-25";
const TOOLS:[(&str,&str,&str);3]=[
    ("jauria_launch_session","orchestration_launch","Lanza una hija Codex en . o una subcarpeta. Prompt de hasta 16 KiB. Conserva la clave y consulta el estado ante una respuesta perdida. Nunca repitas una entrega incierta con otra clave."),
    ("jauria_list_children","orchestration_children","Consulta las hijas de esta sesión."),
    ("jauria_launch_status","orchestration_receipt","Consulta un lanzamiento por su clave sin reenviar.")];

fn tools() -> Vec<Value> {
    TOOLS.iter().map(|(name,op,description)|{
            let mut fields=json!({});
            if *op=="orchestration_launch" {
                fields=json!({"provider":{"type":"string","enum":["codex"]},"cwd":{"type":"string","minLength":1,"maxLength":4096},"title":{"type":"string","minLength":1,"maxLength":120},"prompt":{"type":"string","minLength":1,"maxLength":16384}});
            }
            if *op!="orchestration_children"{fields["idempotencyKey"]=json!({"type":"string","minLength":1,"maxLength":128});}
            let required=fields.as_object().unwrap().keys().collect::<Vec<_>>();
            json!({"name":name,"description":description,"inputSchema":{"type":"object","properties":fields,"required":required,"additionalProperties":false}})
        }).collect()
}

fn tool_call(params:&Value) -> Value{
    let args=params.get("arguments").cloned().unwrap_or(json!({}));
    let result=TOOLS.iter().find(|(name,_,_)|params["name"]==*name).and_then(|(_,op,_)|{
            crate::rpc_contract::restricted_args(op,&args).ok()?;
            crate::orchestration_client::request(op,args).ok()
        });
    match result{
        Some(value)=>json!({"content":[{"type":"text","text":value.to_string()}],"structuredContent":value}),
        None=>json!({"isError":true,"content":[{"type":"text","text":"Operación no confirmada. Comprueba autorización, carpeta, cuota y contenido de la clave. Consulta el estado sin reenviar."}]})
    }
}
fn response(message: &Value) -> Option<Value> {
    let id=message.get("id")?.clone();
    if message["jsonrpc"]!="2.0" || !(id.is_string() || id.is_number()) {return Some(json!({"jsonrpc":"2.0","id":id,"error":{"code":-32600,"message":"Solicitud JSON-RPC inválida"}}));}
    let result=match message["method"].as_str() {
        Some("initialize") => json!({"protocolVersion":VERSION,"capabilities":{"tools":{}},"serverInfo":{"name":"jauria-sesiones","version":env!("CARGO_PKG_VERSION")}}),
        Some("ping") => json!({}),
        Some("tools/list") => json!({"tools":tools()}),
        Some("tools/call") => tool_call(&message["params"]),
        _ => return Some(json!({"jsonrpc":"2.0","id":id,"error":{"code":-32601,"message":"Método MCP no disponible"}})),
    };
    Some(json!({"jsonrpc":"2.0","id":id,"result":result}))
}

pub fn run() -> Result<()> {
    let stdin=io::stdin();let mut input=BufReader::new(stdin.lock());let stdout=io::stdout();let mut output=stdout.lock();
    loop {
        let mut line=Vec::new();
        let count=(&mut input).take(MAX_LINE+1).read_until(b'\n',&mut line)?;
        if count==0 {return Ok(());}
        ensure!(count as u64<=MAX_LINE && line.last()==Some(&b'\n'),"Mensaje MCP demasiado grande o incompleto");
        let message:Value=match serde_json::from_slice(&line) {
            Ok(value)=>value,
            Err(_)=>{writeln!(output,"{}",json!({"jsonrpc":"2.0","id":null,"error":{"code":-32700,"message":"JSON inválido"}}))?;output.flush()?;continue;}
        };
        if let Some(value)=response(&message) {serde_json::to_writer(&mut output,&value)?;output.write_all(b"\n")?;output.flush()?;}
    }
}

#[cfg(test)]
mod tests{
    use super::*;
    #[test] fn closed_tools() {
        assert_eq!(tools().len(),3);
        for tool in tools(){assert_eq!(tool["inputSchema"]["additionalProperties"],false);}
        for name in ["input","codex_permission","jauria_create_project","jauria_launch_session"]{
            assert_eq!(tool_call(&json!({"name":name,"arguments":{"parentId":"p"}}))["isError"],true);
        }
        assert!(response(&json!({"method":"notifications/initialized"})).is_none());
        assert_eq!(response(&json!({"id":1,"jsonrpc":"2.0","method":"initialize"})).unwrap()["result"]["serverInfo"]["name"],"jauria-sesiones");
    }
}
