//! 探検ログの定期生成。文面CSVの内容は同一の素材revisionから取得し、プロセス内で保持する。
use super::*;
use crate::messages::message;

const MAX_RUNS: i64 = 16;
const MAX_MEMBERS: i64 = 5000;
const REFRESH_MS: i64 = 30 * 60 * 1000;
const RETRY_MS: i64 = 60_000;
const PREFIX: &str = "gmtt:";

struct Templates([Vec<String>; 3]);

fn parse_csv(body: &str) -> Result<Vec<String>> {
    if body.len() > 64 * 1024 {
        return Err("GmttCsvLimit".into());
    }
    let mut rows = Vec::new();
    for row in body.trim_start_matches('\u{feff}').lines() {
        if row.trim().is_empty() {
            continue;
        }
        let (part, _) = row.split_once(',').ok_or("GmttCsvFormat")?;
        let part = part.trim();
        // ＠は各ファイルの終端印。先頭行のコメントより前の文面も候補。
        if part == "＠" {
            break;
        }
        if part.is_empty() || part.encode_utf16().count() > 256 || rows.len() >= 1000 {
            return Err("GmttCsvFormat".into());
        }
        rows.push(part.to_owned());
    }
    if rows.is_empty() {
        return Err("GmttCsvEmpty".into());
    }
    Ok(rows)
}

impl Templates {
    async fn load(runtime: &Runtime) -> Result<Self> {
        let assets = runtime.assets.pinned().await?;
        let mut rows = [vec![], vec![], vec![]];
        for (i, parts) in rows.iter_mut().enumerate() {
            let url = format!(
                "https://raw.githubusercontent.com/sinsuirakv0/KBC-rakv0-assets/{}/jp/sitedata/res/GamatotoExpedition_Log_{}_ja.csv",
                assets.revision(),
                i + 1
            );
            *parts = parse_csv(&assets.get_text(&url).await?)?;
        }
        Ok(Self(rows))
    }

    fn render(&self, now: i64, leader: &str, member: Option<&str>, random: [i64; 4]) -> String {
        let member = member.unwrap_or(leader);
        let subject = if random[0].unsigned_abs() % 2 == 0 { leader } else { member };
        let mut text = String::new();
        for (rows, rng) in self.0.iter().zip(&random[1..]) {
            let row = &rows[(rng.unsigned_abs() % rows.len() as u64) as usize];
            // 名前自体に置換語が含まれても再展開しない。
            let mut rest = row.as_str();
            while let Some((index, token)) = ["ガマトト", "隊員"]
                .iter()
                .filter_map(|word| rest.find(*word).map(|index| (index, *word)))
                .min_by_key(|(index, _)| *index)
            {
                text.push_str(&rest[..index]);
                text.push_str(if token == "ガマトト" { leader } else { member });
                rest = &rest[index + token.len()..];
            }
            text.push_str(rest);
        }
        let timestamp = chrono::DateTime::<chrono::Utc>::from_timestamp_millis(now)
            .unwrap_or_default()
            .with_timezone(&chrono::FixedOffset::east_opt(9 * 3600).unwrap())
            .format("%H:%M:%S").to_string();
        format!("{timestamp} {subject}{text}")
    }
}

pub(super) fn parse(text: &str) -> Option<Input> {
    let mut words = text.split_whitespace();
    let name = words.next()?;
    if !name.eq_ignore_ascii_case("!gmttmes") && !name.eq_ignore_ascii_case("o.gmttmes") {
        return None;
    }
    Some(Input {
        name: "gmttmes".into(),
        args: words.take(2).map(str::to_owned).collect(),
        body: String::new(),
    })
}

fn interval(args: &[String]) -> Option<i64> {
    if args.len() != 1 || !args[0].bytes().all(|c| c.is_ascii_digit()) {
        return None;
    }
    args[0].parse::<u32>().ok().filter(|n| *n >= 1).map(|n| i64::from(n) * 1000)
}

pub(super) fn initialize(db: &Connection) -> Result<()> {
    db.execute_batch("CREATE TABLE IF NOT EXISTS gmtt_runs(
        chat TEXT PRIMARY KEY, run TEXT NOT NULL UNIQUE, square TEXT NOT NULL,
        bot_id TEXT NOT NULL, bot_name TEXT NOT NULL DEFAULT '', interval_ms INTEGER NOT NULL,
        next_due INTEGER NOT NULL, refresh_at INTEGER NOT NULL, ready INTEGER NOT NULL DEFAULT 0,
        fetching INTEGER NOT NULL DEFAULT 0, seq INTEGER NOT NULL DEFAULT 0,
        pages INTEGER NOT NULL DEFAULT 0);
        CREATE TABLE IF NOT EXISTS gmtt_members(
        chat TEXT NOT NULL, member TEXT NOT NULL, name TEXT NOT NULL, present INTEGER NOT NULL,
        PRIMARY KEY(chat,member));
        DELETE FROM actions WHERE event_id LIKE 'gmtt:%' AND status IN ('queued','claimed','querying');
        DELETE FROM gmtt_members;
        UPDATE gmtt_runs SET ready=0,fetching=0,refresh_at=0;")?;
    Ok(())
}

fn cancel(tx: &Transaction<'_>, chat: &str) -> Result<bool> {
    let changed = tx.execute("DELETE FROM gmtt_runs WHERE chat=?1", [chat])? > 0;
    tx.execute("DELETE FROM gmtt_members WHERE chat=?1", [chat])?;
    // すでに通信中の操作は取り消せない。未取得のActionだけを消す。
    tx.execute("DELETE FROM actions WHERE chat=?1 AND event_id LIKE 'gmtt:%' AND status='queued'", [chat])?;
    Ok(changed)
}

pub(super) fn execute(runtime: &Runtime, tx: &Transaction<'_>, job: &Job, now: i64) -> Result<()> {
    let messages = &runtime.content.messages;
    if bot_rank(tx, job)? < 2 {
        return reply(tx, job, message!(messages, "common.bot_admin_only"), now);
    }
    let (event, chat, _, _, _) = identity(&job.event);
    let args = &job.input.args;
    if args.len() == 1 && args[0].eq_ignore_ascii_case("del") {
        let key = if cancel(tx, chat)? {
            message!(messages, "gmtt.stopped")
        } else {
            message!(messages, "gmtt.inactive")
        };
        return reply(tx, job, key, now);
    }
    let Some(ms) = interval(args) else {
        return reply(tx, job, runtime.content.command_help("gmttmes").unwrap_or_default(), now);
    };
    let exists: bool = tx.query_row("SELECT EXISTS(SELECT 1 FROM gmtt_runs WHERE chat=?1)", [chat], |r| r.get(0))?;
    if !exists && tx.query_row("SELECT count(*) FROM gmtt_runs", [], |r| r.get::<_, i64>(0))? >= MAX_RUNS {
        return reply(tx, job, message!(messages, "gmtt.capacity"), now);
    }
    let context = remote::context(job)?;
    // 実行トーク単位で置換する。同じトークに二重の開始は作らない。
    cancel(tx, chat)?;
    tx.execute("INSERT INTO gmtt_runs(chat,run,square,bot_id,interval_ms,next_due,refresh_at)
        VALUES(?1,?2,?3,?4,?5,?6,?7)", params![chat,format!("{PREFIX}{event}"),context.square_id,context.bot_member_id,ms,now+ms,now])?;
    reply(tx, job, message!(messages, "gmtt.started", seconds = ms / 1000), now)
}

pub(crate) fn active(db: &Connection, chat: &str, run: &str) -> Result<bool> {
    Ok(db.query_row("SELECT EXISTS(SELECT 1 FROM gmtt_runs WHERE chat=?1 AND run=?2)", params![chat,run], |r| r.get(0))?)
}

fn query(tx: &Transaction<'_>, chat: &str, run: &str, request: OcRequest, now: i64) -> Result<()> {
    tx.execute("UPDATE gmtt_runs SET seq=seq+1,pages=pages+?3 WHERE chat=?1 AND run=?2", params![chat,run, matches!(&request, OcRequest::Members { .. })])?;
    let seq: i64 = tx.query_row("SELECT seq FROM gmtt_runs WHERE chat=?1", [chat], |r| r.get(0))?;
    insert_action(tx, &CoreAction::OcApi {
        action_id: format!("{run}:query:{seq}"), event_id: run.into(), chat_id: chat.into(),
        request, continuation: String::new(), created_at_ms: now,
    }, now)
}

fn fail(runtime: &Runtime, tx: &Transaction<'_>, chat: &str, run: &str, now: i64, code: &str) -> Result<()> {
    eprintln!("Gmtt roster: {code}");
    cancel(tx, chat)?;
    if !crate::permissions::stopped(tx, chat)? && crate::skd::pending_count(tx)? < crate::MAX_ACTIONS {
        runtime.enqueue_responses(tx, &format!("gmtt-status:{run}"), chat,
            vec![(message!(&runtime.content.messages, "gmtt.roster_failed").into(), now, None)], None, now)?;
    }
    Ok(())
}

// 同じトークの照会だけを継続する。古い開始の照会結果で新しい世代を変更しない。
pub(super) fn complete(runtime: &Runtime, tx: &Transaction<'_>, action: &CoreAction, result: &ActionResult, now: i64) -> Result<bool> {
    let (chat, run) = match action {
        CoreAction::OcApi { chat_id, event_id, .. } | CoreAction::SendMessage { chat_id, event_id, .. }
            if event_id.starts_with(PREFIX) => (chat_id.as_str(), event_id.as_str()),
        _ => return Ok(false),
    };
    if !active(tx, chat, run)? {
        return Ok(true);
    }
    let CoreAction::OcApi { request, .. } = action else {
        // 結果不明・確定失敗を繰り返して未解決Outboxを圧迫しない。
        if !matches!(result.status, DeliveryStatus::Sent) {
            cancel(tx, chat)?;
        }
        return Ok(true);
    };
    if crate::permissions::stopped(tx, chat)? {
        tx.execute("UPDATE gmtt_runs SET ready=0,fetching=0,refresh_at=?2 WHERE chat=?1", params![chat,now])?;
        return Ok(true);
    }
    if !matches!(result.status, DeliveryStatus::Sent) {
        fail(runtime, tx, chat, run, now, &result.code)?;
        return Ok(true);
    }
    let Some(data) = &result.oc_result else {
        fail(runtime, tx, chat, run, now, "MissingRosterResult")?;
        return Ok(true);
    };
    if serde_json::to_vec(data)?.len() > 32 * 1024 {
        fail(runtime, tx, chat, run, now, "RosterResultLimit")?;
        return Ok(true);
    }
    let (square, bot, pages): (String, String, i64) = tx.query_row(
        "SELECT square,bot_id,pages FROM gmtt_runs WHERE chat=?1", [chat],
        |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))?;
    let members_request = |token| OcRequest::Members {
        chat_members: Some(true), square_id: square.clone(), query: String::new(),
        state: "JOINED".into(), continuation_token: token,
    };
    match request {
        OcRequest::Inspect { .. } => {
            let Some(context) = data.context.as_ref().filter(|c|
                c.square_id == square && c.bot_member_id == bot && c.actor.member_id == bot
                && c.actor.square_id == square && matches!(c.actor.state.as_str(), "JOINED" | "2")
                && !c.actor.name.trim().is_empty() && c.actor.name.len() <= 320) else {
                fail(runtime, tx, chat, run, now, "InvalidBotProfile")?;
                return Ok(true);
            };
            tx.execute("UPDATE gmtt_runs SET bot_name=?2 WHERE chat=?1", params![chat,context.actor.name])?;
            query(tx, chat, run, members_request(None), now)?;
        }
        OcRequest::Members { continuation_token, .. } => {
            if data.members.len() > 20 || data.members.iter().any(|m| m.square_id != square || m.name.len() > 320 || m.member_id.len() > 256) {
                fail(runtime, tx, chat, run, now, "InvalidRosterPage")?;
                return Ok(true);
            }
            for member in &data.members {
                if member.member_id != bot && matches!(member.state.as_str(), "JOINED" | "2") && !member.name.trim().is_empty() {
                    tx.execute("INSERT OR IGNORE INTO gmtt_members VALUES(?1,?2,?3,1)", params![chat,member.member_id,member.name])?;
                }
            }
            if tx.query_row("SELECT count(*) FROM gmtt_members WHERE chat=?1 AND present=1", [chat], |r| r.get::<_, i64>(0))? > MAX_MEMBERS {
                fail(runtime, tx, chat, run, now, "RosterCapacity")?;
                return Ok(true);
            }
            if let Some(token) = data.continuation_token.as_ref().filter(|v| !v.is_empty()) {
                // Inspect + 最大250ページ。循環するtokenや異常な件数を有限にする。
                if token.len() > 2048 || continuation_token.as_ref() == Some(token) || pages >= 250 {
                    fail(runtime, tx, chat, run, now, "RosterPageLimit")?;
                    return Ok(true);
                }
                query(tx, chat, run, members_request(Some(token.clone())), now)?;
            } else {
                tx.execute("UPDATE gmtt_runs SET ready=1,fetching=0,next_due=?2+interval_ms,refresh_at=?3 WHERE chat=?1", params![chat,now,now+REFRESH_MS])?;
            }
        }
        _ => return Err("InvalidGmttRequest".into()),
    }
    Ok(true)
}

// 参加・退出・改名通知で照会済みの一覧を更新する。OC全体の参加だけではサブトークに追加しない。
pub(super) fn observe(tx: &Transaction<'_>, event: &CoreEvent, now: i64) -> Result<()> {
    let CoreEvent::MemberChanged { square_id, chat_id, member_id, display_name, scope, state, .. } = event else { return Ok(()); };
    if matches!(state.as_str(), "LEFT" | "BANNED" | "KICK_OUT") {
        tx.execute("UPDATE gmtt_members SET present=0 WHERE member=?1 AND chat IN
            (SELECT chat FROM gmtt_runs WHERE square=?2 AND (?3='square' OR chat=?4))", params![member_id,square_id,scope,chat_id])?;
        // ページ照会中の退出が後のページから復活しないように印を残す。
        tx.execute("INSERT OR IGNORE INTO gmtt_members
            SELECT chat,?1,'',0 FROM gmtt_runs WHERE fetching=1 AND square=?2 AND (?3='square' OR chat=?4)
            AND (SELECT count(*) FROM gmtt_members WHERE chat=gmtt_runs.chat)<5500", params![member_id,square_id,scope,chat_id])?;
    } else if state == "NAME" && !display_name.trim().is_empty() {
        tx.execute("UPDATE gmtt_members SET name=?3 WHERE member=?1 AND chat IN (SELECT chat FROM gmtt_runs WHERE square=?2)", params![member_id,square_id,display_name])?;
        tx.execute("UPDATE gmtt_runs SET bot_name=?3 WHERE bot_id=?1 AND square=?2", params![member_id,square_id,display_name])?;
    } else if scope == "chat" && state == "JOINED" {
        if display_name.trim().is_empty() {
            tx.execute("UPDATE gmtt_runs SET refresh_at=min(refresh_at,?2) WHERE chat=?1 AND ready=1", params![chat_id,now+10_000])?;
        } else {
            tx.execute("INSERT INTO gmtt_members SELECT chat,?2,?3,1 FROM gmtt_runs
                WHERE chat=?1 AND square=?4 AND bot_id<>?2 AND (SELECT count(*) FROM gmtt_members WHERE chat=?1)<5500
                AND (SELECT count(*) FROM gmtt_members WHERE chat=?1 AND present=1)<5000
                ON CONFLICT(chat,member) DO UPDATE SET name=excluded.name,present=1", params![chat_id,member_id,display_name,square_id])?;
        }
    }
    Ok(())
}

impl Runtime {
    pub(crate) async fn gmtt_loop(&self) {
        let mut templates = None;
        let mut retry_at = 0;
        loop {
            let notified = self.wake.notified();
            tokio::pin!(notified);
            notified.as_mut().enable();
            if self.cancel.is_cancelled() { return; }
            let active = self.database.lock().ok().is_some_and(|db|
                db.query_row("SELECT EXISTS(SELECT 1 FROM gmtt_runs)", [], |r| r.get::<_, bool>(0)).unwrap_or(false));
            if !active {
                tokio::select! { _ = self.cancel.cancelled() => return, _ = notified => {} }
                continue;
            }
            if templates.is_none() && crate::now_ms() >= retry_at {
                let result = tokio::select! { _ = self.cancel.cancelled() => return, result = Templates::load(self) => result };
                match result {
                    Ok(catalog) => templates = Some(catalog),
                    Err(error) => {
                        eprintln!("Gmtt CSV: {error}");
                        retry_at = crate::now_ms() + RETRY_MS;
                    }
                }
            }
            let now = crate::now_ms();
            let next = match self.gmtt_tick(templates.as_ref(), now) {
                Ok(next) => next,
                Err(error) => { eprintln!("Gmtt tick: {error}"); now + 1000 }
            };
            let next = if templates.is_none() { next.min(retry_at) } else { next };
            tokio::select! {
                _ = self.cancel.cancelled() => return,
                _ = notified => {},
                _ = tokio::time::sleep(std::time::Duration::from_millis((next-crate::now_ms()).max(1) as u64)) => {},
            }
        }
    }

    fn gmtt_tick(&self, templates: Option<&Templates>, now: i64) -> Result<i64> {
        let mut db = self.database.lock().map_err(|_| "DatabaseLock")?;
        let tx = db.transaction()?;
        let runs = tx.prepare("SELECT chat,run,bot_name,interval_ms,next_due,refresh_at,ready,fetching FROM gmtt_runs ORDER BY next_due")?
            .query_map([], |r| Ok((r.get::<_,String>(0)?,r.get::<_,String>(1)?,r.get::<_,String>(2)?,
                r.get::<_,i64>(3)?,r.get::<_,i64>(4)?,r.get::<_,i64>(5)?,r.get::<_,bool>(6)?,r.get::<_,bool>(7)?)))?
            .collect::<std::result::Result<Vec<_>,_>>()?;
        let mut next = now + RETRY_MS;
        let mut queued = false;
        let mut pending = crate::skd::pending_count(&tx)?;
        for (chat,run,bot,interval,due,refresh,ready,fetching) in runs {
            if crate::permissions::stopped(&tx, &chat)? { continue; }
            if !fetching && refresh <= now && pending < crate::MAX_ACTIONS - 32 {
                tx.execute("DELETE FROM gmtt_members WHERE chat=?1", [&chat])?;
                tx.execute("UPDATE gmtt_runs SET fetching=1,ready=0,pages=0 WHERE chat=?1", [&chat])?;
                query(&tx, &chat, &run, OcRequest::Inspect { chat_id: chat.clone(), member_ids: vec![] }, now)?;
                pending += 1;
                queued = true;
                continue;
            }
            if !fetching { next = next.min(refresh.max(now+1000)); }
            if !ready { continue; }
            if due > now { next = next.min(due); continue; }
            let Some(templates) = templates else { continue; };
            // 遅延した周期をまとめて送らない。一つのトークに未送信ログを最大1件だけ置く。
            tx.execute("UPDATE gmtt_runs SET next_due=?2 WHERE chat=?1", params![chat,now+interval])?;
            next = next.min(now+interval);
            if pending >= crate::MAX_ACTIONS - 32 || tx.query_row(
                "SELECT EXISTS(SELECT 1 FROM actions WHERE event_id=?1 AND status IN ('queued','claimed','sending','unknown'))",
                [&run], |r| r.get::<_,bool>(0))? { continue; }
            let member: Option<String> = tx.query_row("SELECT name FROM gmtt_members WHERE chat=?1 AND present=1 AND length(name)>0 ORDER BY random() LIMIT 1", [&chat], |r| r.get(0)).optional()?;
            let random = tx.query_row("SELECT random(),random(),random(),random()", [], |r| Ok([r.get(0)?,r.get(1)?,r.get(2)?,r.get(3)?]))?;
            let text = templates.render(now, &bot, member.as_deref(), random);
            insert_action(&tx, &CoreAction::SendMessage {
                action_id: format!("{run}:log:{now}"), event_id: run, chat_id: chat,
                related_message_id: String::new(), text, emojis: None, thread_root_id: None,
                thread_contents: None, image_url: None, attachment: None, mention: None,
                replace_message_id: None, is_prompt: false, created_at_ms: now,
            }, now)?;
            queued = true;
            pending += 1;
        }
        tx.commit()?;
        if queued { self.wake.notify_waiters(); }
        Ok(next)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn csv_and_time() {
        let rows = parse_csv("\u{feff}テスト,\t// comment\r\n候補,\r\n＠,\r\n無視,").unwrap();
        assert_eq!(rows, ["テスト", "候補"]);
        let templates = Templates([vec!["が".into()],vec!["隊員と".into()],vec!["休憩した".into()]]);
        assert_eq!(templates.render(0,"Bot",Some("参加者"),[0,0,0,0]), "09:00:00 Botが参加者と休憩した");
        assert_eq!(templates.render(1000,"Bot",Some("参加者"),[1,0,0,0]), "09:00:01 参加者が参加者と休憩した");
    }

    #[test]
    fn interval_bounds() {
        assert_eq!(interval(&["1".into()]), Some(1000));
        assert_eq!(interval(&["5".into()]), Some(5000));
        for invalid in ["0", "-1", "1.5", "del", "99999999999999999999"] {
            assert_eq!(interval(&[invalid.into()]), None);
        }
        assert_eq!(interval(&["1".into(),"2".into()]), None);
    }
    #[tokio::test]
    async fn admin_schedule_and_stop() {
        let path = std::env::temp_dir().join(format!("kbc-gmtt-{}-{}",std::process::id(),crate::now_ms()));
        let runtime = Runtime::open(serde_json::from_value(serde_json::json!({
            "databasePath":path.join("core.sqlite"),"ownerId":"gmtt-fixture",
            "contentDirectory":std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../content")
        })).unwrap()).unwrap();
        let submit = |id: &str, text: &str| {
            runtime.submit_batch(serde_json::from_value(serde_json::json!({
                "protocolVersion":PROTOCOL_VERSION,"streamKey":"fixture","checkpoint":id,
                "baselineBeforeMs":null,"events":[{"type":"messageReceived","eventId":id,
                    "chatId":"mfixture","squareId":"sfixture","messageId":id,"text":text,
                    "senderId":"padmin","botMemberId":"pbot","createdAtMs":crate::now_ms()}]
            })).unwrap()).unwrap();
        };
        let member = |id: &str, name: &str| OcMember {
            member_id:id.into(), square_id:"sfixture".into(), name:name.into(),
            role:"MEMBER".into(),state:"JOINED".into(),revision:"1".into(),created_at_ms:None
        };
        let context = |actor: OcMember| OcContext {
            square_id:"sfixture".into(),chat_name:"fixture".into(),bot_member_id:"pbot".into(),
            bot_role:"MEMBER".into(),actor,authority:String::new()
        };
        let finish_context = |action: CoreAction, data: OcResult| {
            let CoreAction::OcApi { action_id, .. } = action else { panic!("expected query"); };
            runtime.mark_sending(&action_id).unwrap();
            runtime.complete_action(ActionResult {
                action_id,status:DeliveryStatus::Sent,code:"OK".into(),message_id:None,oc_result:Some(data)
            }).unwrap();
        };
        async fn take_query(runtime: &Runtime) -> CoreAction {
            tokio::time::timeout(std::time::Duration::from_secs(2),runtime.next_query_action()).await.unwrap().unwrap().unwrap()
        }
        async fn take_delivery(runtime: &Runtime) -> CoreAction {
            tokio::time::timeout(std::time::Duration::from_secs(2),runtime.next_action()).await.unwrap().unwrap().unwrap()
        }
        let finish_reply = |action: CoreAction| {
            let CoreAction::SendMessage { action_id,text,.. } = action else { panic!("expected reply"); };
            runtime.mark_sending(&action_id).unwrap();
            runtime.complete_action(ActionResult{action_id,status:DeliveryStatus::Sent,code:"OK".into(),message_id:Some("reply".into()),oc_result:None}).unwrap();
            text
        };
        let count_runs = || runtime.database.lock().unwrap().query_row("SELECT count(*) FROM gmtt_runs",[],|r|r.get::<_,i64>(0)).unwrap();
        submit("a","o.gmttmes 1");
        finish_context(take_query(&runtime).await,OcResult{context:Some(context(member("padmin","管理者"))),..Default::default()});
        assert_eq!(count_runs(),0);
        let denial = finish_reply(take_delivery(&runtime).await);
        assert_eq!(denial, message!(&runtime.content.messages,"common.bot_admin_only"));
        crate::permissions::set_role(&runtime.database.lock().unwrap(),"sfixture","mfixture","padmin","admin",false,("fixture",crate::now_ms())).unwrap();
        submit("b","o.gmttmes 1");
        finish_context(take_query(&runtime).await,OcResult{context:Some(context(member("padmin","管理者"))),..Default::default()});
        assert_eq!(count_runs(),1);
        finish_reply(take_delivery(&runtime).await);
        runtime.gmtt_tick(None,crate::now_ms()).unwrap();
        finish_context(take_query(&runtime).await,OcResult{context:Some(context(member("pbot","Bot"))),..Default::default()});
        finish_context(take_query(&runtime).await,OcResult{members:vec![member("padmin","管理者")],..Default::default()});
        let templates = Templates([vec!["が".into()],vec!["休憩を".into()],vec!["した".into()]]);
        let then = crate::now_ms()+2000;
        runtime.gmtt_tick(Some(&templates),then).unwrap();
        runtime.gmtt_tick(Some(&templates),then+1000).unwrap();
        assert_eq!(runtime.database.lock().unwrap().query_row("SELECT count(*) FROM actions WHERE event_id='gmtt:b' AND status='queued'",[],|r|r.get::<_,i64>(0)).unwrap(),1);
        submit("c","o.gmttmes del");
        finish_context(take_query(&runtime).await,OcResult{context:Some(context(member("padmin","管理者"))),..Default::default()});
        assert_eq!(count_runs(),0);
        assert_eq!(runtime.database.lock().unwrap().query_row("SELECT count(*) FROM actions WHERE event_id='gmtt:b' AND status='queued'",[],|r|r.get::<_,i64>(0)).unwrap(),0);
        runtime.shutdown();
        drop(runtime);
        let _ = std::fs::remove_dir_all(path);
    }

}
