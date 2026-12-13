// Native transport. Only the parent process holds the other ends of the pipes.
use super::*;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
pub async fn serve(server: App) -> Result<()> {
    let mut lines = BufReader::new(tokio::io::stdin()).lines();
    let mut out = tokio::io::stdout();
    let mut events = server.updates.subscribe();
    let (tx, mut rx) = tokio::sync::mpsc::channel::<V>(64);
    let mut term = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())?;
    loop {
        let result = tokio::select! {
        _=term.recv()=>break,
        line=lines.next_line()=>{
        let Some(text)=line? else{break};
        let request:V=serde_json::from_str(&text)?;
        let id=request["id"].clone();
        let a=server.clone();let tx=tx.clone();
        tokio::spawn(async move{
        let reply=match action(a,request["body"].clone()).await{
        Ok(data)=>json!({"id":id,"data":data}),
        Err(e)=>json!({"id":id,"error":e.to_string()})};
        let _=tx.send(reply).await;
        });
        continue
        },
        event=events.recv()=>json!({"event":event.unwrap_or_else(|_|"update".into())}),
        Some(reply)=rx.recv()=>reply
        };
        out.write_all(format!("{result}\n").as_bytes()).await?;
        out.flush().await?;
    }
    Ok(())
}
