use anyhow::{Result,ensure};
use serde_json::{Value,json};
use std::path::PathBuf;

pub struct Channel {
    pub runner:PathBuf,pub handle:PathBuf,pub socket:PathBuf,
}
impl Channel {
    pub fn overrides(&self) -> Result<Vec<String>> {
        ensure!(self.runner.is_absolute() && self.handle.is_absolute(),"Ruta MCP inválida");
        Ok(vec![format!("mcp_servers.jauria-sesiones.command={}",serde_json::to_string(&self.runner)?),
                r#"mcp_servers.jauria-sesiones.args=["--orchestration-mcp"]"#.into(),
                format!("mcp_servers.jauria-sesiones.env.JAURIA_SESIONES_HANDLE={}",serde_json::to_string(&self.handle)?),
                "mcp_servers.jauria-sesiones.env_vars=[]".into(),"mcp_servers.jauria-sesiones.enabled=true".into()])
    }
    pub fn verify(&self,v:&Value) -> Result<()> {
        ensure!(v["enabled"]==true && v["command"]==json!(self.runner)
            && v["args"]==json!(["--orchestration-mcp"]) && v["env"]==json!({"JAURIA_SESIONES_HANDLE":self.handle})
            && v["env_vars"]==json!([]) && v["cwd"].is_null() && v["url"].is_null()
            && v["enabled_tools"].is_null() && v["disabled_tools"].is_null(),"Configuración MCP inválida");
        Ok(())
    }
}
impl Drop for Channel {
    fn drop(&mut self){let _=std::fs::remove_file(&self.handle);let _=std::fs::remove_file(&self.socket);}
}
