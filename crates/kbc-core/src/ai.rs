// AIは既存のOC権限確認・準備Worker・Outboxを利用する。LINE操作のToolは持たない。
use crate::{Result, Runtime, media::{MediaJob, MediaRequest}, now_ms};
use rusqlite::{Connection, OptionalExtension, Transaction, params};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::time::Duration;

const TTL_MS: i64 = 30 * 24 * 60 * 60 * 1000;
const MAX_MEMORY_BYTES: usize = 16000;

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Request {
    pub chat_id: String,
    pub member_id: String,
    pub display_name: String,
    pub question: String,
    #[serde(default)]
    pub allow_copilot: bool,
}
#[derive(Deserialize)]
pub struct Output {
    pub text: String,
    pub memory: Option<Value>,
}

pub fn initialize(db: &Connection) -> Result<()> {
    db.execute_batch("CREATE TABLE IF NOT EXISTS ai_memory (
        chat TEXT NOT NULL, member TEXT NOT NULL, payload TEXT NOT NULL, updated INTEGER NOT NULL,
        PRIMARY KEY(chat,member));
        CREATE INDEX IF NOT EXISTS ai_memory_updated ON ai_memory(updated);")?;
    Ok(())
}
pub fn cleanup(db: &Connection, now: i64) -> Result<()> {
    db.execute("DELETE FROM ai_memory WHERE updated<=?1", [now-TTL_MS])?;
    Ok(())
}
pub fn enabled() -> bool {
    std::env::var("KBC_AI_ENABLED").as_deref() == Ok("1")
        && std::env::var("KBC_AI_LOCAL_URL").is_ok()
        && std::env::var("KBC_AI_LOCAL_SECRET").is_ok()
}
pub fn parse(text: &str) -> Option<String> {
    let input = text.trim().strip_prefix('!').or_else(|| text.trim().strip_prefix("o."))?;
    let end = input.find(char::is_whitespace).unwrap_or(input.len());
    if !input[..end].eq_ignore_ascii_case("ai") { return None; }
    Some(input[end..].trim().to_owned())
}
pub fn enqueue(runtime: &Runtime, tx: &Transaction<'_>, event_id: &str,
    request: Request, now: i64) -> Result<()> {
    let chat_id = request.chat_id.clone();
    let answer = |body: &str| runtime.enqueue_responses(tx,event_id,&chat_id,vec![(body.into(),now,None)],None,now);
    if !enabled() {return answer("AI機能は現在無効です。");}
    if request.question.is_empty() || request.question == "help" {
        return answer("!ai 質問\n!ai status（利用量）\n!ai reset（このトークの自分のAI記憶を削除）");
    }
    if request.question.chars().count()>600 {return answer("AIへの質問は600文字以内でお願いします。");}
    // 同じ利用者とトークの実行順を保ち、AI待機を通常準備Workerへ大量投入しない。
    let pending: i64 = tx.query_row("SELECT count(*) FROM actions
        WHERE status IN ('queued','preparing') AND json_extract(payload,'$.type')='prepareMedia'
        AND json_extract(json_extract(payload,'$.request'),'$.request.Ai') IS NOT NULL", [], |r|r.get(0))?;
    if pending>=1 {return answer("AIは現在処理中です。しばらく待ってから実行してください。");}
    if matches!(request.question.as_str(),"reset"|"記憶削除") {
        tx.execute("DELETE FROM ai_memory WHERE chat=?1 AND member=?2",params![request.chat_id,request.member_id])?;
        return answer("このトークでのあなたのAI記憶を削除しました。");
    }
    let job=MediaJob{catalog_revision:String::new(),request:MediaRequest::Ai(request)};
    runtime.enqueue_responses(tx,event_id,&chat_id,vec![(String::new(),now,Some(job))],None,now)
}
pub async fn prepare(runtime: &Runtime, request: &Request) -> Result<Output> {
    if !enabled() {return Err("AiDisabled".into());}
    let memory = {
        let db=runtime.database.lock().map_err(|_|"DatabaseLock")?;
        let payload: Option<String>=db.query_row(
            "SELECT payload FROM ai_memory WHERE chat=?1 AND member=?2 AND updated>?3",
            params![request.chat_id,request.member_id,now_ms()-TTL_MS],|r|r.get(0)).optional()?;
        payload.filter(|p|p.len()<=MAX_MEMORY_BYTES).and_then(|p|serde_json::from_str::<Value>(&p).ok())
    };
    let endpoint=reqwest::Url::parse(&std::env::var("KBC_AI_LOCAL_URL")?)?;
    if endpoint.scheme()!="http" || endpoint.host_str()!=Some("127.0.0.1") || endpoint.port().is_none() || endpoint.path()!="/chat" || !endpoint.username().is_empty() || endpoint.password().is_some() || endpoint.query().is_some() || endpoint.fragment().is_some() {
        return Err("InvalidAiEndpoint".into());
    }
    let secret=std::env::var("KBC_AI_LOCAL_SECRET")?;
    let data=serde_json::json!({"chatId":request.chat_id,"memberId":request.member_id,
        "displayName":request.display_name,"question":request.question,"allowCopilot":request.allow_copilot,"memory":memory});
    let client=reqwest::Client::builder().timeout(Duration::from_secs(95)).redirect(reqwest::redirect::Policy::none()).no_proxy().build()?;
    let response=client.post(endpoint).bearer_auth(secret).header("content-type","application/json")
        .body(serde_json::to_string(&data)?).send().await?;
    if !response.status().is_success() || response.content_length().is_some_and(|n|n>32000) {return Err("AiBridgeUnavailable".into());}
    let body=response.bytes().await?;
    if body.len()>32000 {return Err("AiResponseLimit".into());}
    let output:Output=serde_json::from_slice(&body)?;
    if output.text.is_empty() || output.text.encode_utf16().count()>1500 {return Err("AiResponseLimit".into());}
    if let Some(v)=&output.memory && (!v.is_object() || serde_json::to_string(v)?.len()>MAX_MEMORY_BYTES) {
        return Err("AiMemoryLimit".into());
    }
    Ok(output)
}
pub fn remember(tx: &Transaction<'_>, request: &Request, output: &Output, now: i64) -> Result<()> {
    // 状態確認・未認証・失敗時は以前の記憶の期限を延長しない。
    if let Some(v)=&output.memory {
        let data=serde_json::to_string(v)?;
        if data.len()>MAX_MEMORY_BYTES{return Err("AiMemoryLimit".into());}
        tx.execute("INSERT INTO ai_memory VALUES(?1,?2,?3,?4)
            ON CONFLICT(chat,member) DO UPDATE SET payload=excluded.payload,updated=excluded.updated
            WHERE ai_memory.payload<>excluded.payload",params![request.chat_id,request.member_id,data,now])?;
    } else {
        tx.execute("DELETE FROM ai_memory WHERE chat=?1 AND member=?2",params![request.chat_id,request.member_id])?;
    }
    cleanup(tx,now)?;
    tx.execute("DELETE FROM ai_memory WHERE rowid IN (SELECT rowid FROM ai_memory ORDER BY updated DESC,rowid DESC LIMIT -1 OFFSET 256)",[])?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn command_parsing() {
        assert_eq!(parse("o.AI こんにちは"),Some("こんにちは".into()));
        assert_eq!(parse("!ai reset"),Some("reset".into()));
        assert!(parse("!air").is_none());
    }
    #[test]
    fn memory_scope_and_ttl() -> Result<()> {
        let mut db=Connection::open_in_memory()?;
        initialize(&db)?;
        let tx=db.transaction()?;
        let r=|chat:&str,member:&str|Request{chat_id:chat.into(),member_id:member.into(),display_name:"健康おじ".into(),question:"質問".into(),allow_copilot:false};
        let out=|m:&str|Output{text:"応答".into(),memory:Some(serde_json::json!({"memory":m}))};
        remember(&tx,&r("a","member"),&out("1"),1)?;
        remember(&tx,&r("b","member"),&out("2"),2)?;
        remember(&tx,&r("a","another"),&out("3"),3)?;
        let n:i64=tx.query_row("SELECT count(*) FROM ai_memory",[],|r|r.get(0))?;
        assert_eq!(n,3);
        remember(&tx,&r("a","member"),&Output{text:"reset".into(),memory:None},4)?;
        let n:i64=tx.query_row("SELECT count(*) FROM ai_memory",[],|r|r.get(0))?;
        assert_eq!(n,2);cleanup(&tx,TTL_MS+3)?;
        let n:i64=tx.query_row("SELECT count(*) FROM ai_memory",[],|r|r.get(0))?;assert_eq!(n,0);
        Ok(())
    }
}
