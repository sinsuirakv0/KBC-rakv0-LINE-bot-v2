// にゃんこ用の32ビットXorshift。定期送信は共通Outboxと同じDBで進行位置を保存する。
use super::*;

const PREFIX: &str = "xorshift:";
const MAX_RUNS: i64 = 16;
const RETRY_MS: i64 = 60_000;

fn next_seed(mut seed: u32) -> u32 {
    seed ^= seed << 13;
    seed ^= seed >> 17;
    seed ^= seed << 15;
    seed
}

// 線形変換の累乗で、巨大な回数指定も32段以内で処理する。
fn apply(matrix: &[u32; 32], mut seed: u32) -> u32 {
    let mut value = 0;
    while seed != 0 {
        value ^= matrix[seed.trailing_zeros() as usize];
        seed &= seed - 1;
    }
    value
}

fn advance(mut seed: u32, mut steps: u32) -> u32 {
    let mut matrix = std::array::from_fn(|i| next_seed(1u32 << i));
    while steps != 0 {
        if steps & 1 != 0 {
            seed = apply(&matrix, seed);
        }
        steps >>= 1;
        if steps != 0 {
            matrix = std::array::from_fn(|i| apply(&matrix, matrix[i]));
        }
    }
    seed
}

fn decimal(s: &str) -> Option<u32> {
    if s.is_empty() || !s.bytes().all(|c| c.is_ascii_digit()) {
        return None;
    }
    s.parse().ok()
}

pub(crate) fn calculate(args: &[&str]) -> Option<String> {
    let [seed, range] = args else { return None; };
    let seed = decimal(seed)?;
    let (first, last) = if let Some((start, end)) = range.split_once(['〜', '～', '~', '-']) {
        (decimal(start)?, decimal(end)?)
    } else {
        let step = decimal(range)?;
        (step, step)
    };
    if last.checked_sub(first)? >= 50 {
        return None;
    }
    let mut seed = advance(seed, first);
    let mut rows = Vec::new();
    for step in first..=last {
        rows.push(format!("{step}: {seed}"));
        seed = next_seed(seed);
    }
    Some(rows.join("\n"))
}

pub(super) fn parse(text: &str) -> Option<Input> {
    let mut words = text.split_whitespace();
    let command = words.next()?;
    if !command.eq_ignore_ascii_case("!xorshift") && !command.eq_ignore_ascii_case("o.xorshift") {
        return None;
    }
    if !words.next()?.eq_ignore_ascii_case("mes") {
        return None;
    }
    Some(Input {
        name: "xorshift-mes".into(),
        args: words.take(3).map(str::to_owned).collect(),
        body: String::new(),
    })
}

pub(super) fn initialize(db: &Connection) -> Result<()> {
    db.execute_batch("CREATE TABLE IF NOT EXISTS xorshift_runs(
        chat TEXT PRIMARY KEY, run TEXT NOT NULL UNIQUE, seed INTEGER NOT NULL,
        step INTEGER NOT NULL, interval_ms INTEGER NOT NULL, next_due INTEGER NOT NULL);")?;
    Ok(())
}

pub(crate) fn active(db: &Connection, chat: &str, run: &str) -> Result<bool> {
    Ok(db.query_row(
        "SELECT EXISTS(SELECT 1 FROM xorshift_runs WHERE chat=?1 AND run=?2)",
        params![chat, run], |r| r.get(0))?)
}

fn cancel(tx: &Transaction<'_>, chat: &str) -> Result<bool> {
    let changed = tx.execute("DELETE FROM xorshift_runs WHERE chat=?1", [chat])? > 0;
    // 通信中のものは取り消せない。未取得の予約だけを消す。
    tx.execute("DELETE FROM actions WHERE chat=?1 AND event_id LIKE 'xorshift:%' AND status='queued'", [chat])?;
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
        let body = if cancel(tx, chat)? {
            message!(messages, "xorshift.stopped")
        } else {
            message!(messages, "xorshift.inactive")
        };
        return reply(tx, job, body, now);
    }
    let parsed = match args.as_slice() {
        [seed, interval] => decimal(seed).zip(decimal(interval).filter(|n| *n > 0)),
        _ => None,
    };
    let Some((seed, seconds)) = parsed else {
        return reply(tx, job, runtime.content.command_help("xorshift").unwrap_or_default(), now);
    };
    let exists: bool = tx.query_row("SELECT EXISTS(SELECT 1 FROM xorshift_runs WHERE chat=?1)", [chat], |r| r.get(0))?;
    if !exists && tx.query_row("SELECT count(*) FROM xorshift_runs", [], |r| r.get::<_, i64>(0))? >= MAX_RUNS {
        return reply(tx, job, message!(messages, "xorshift.capacity"), now);
    }
    cancel(tx, chat)?;
    let ms = i64::from(seconds) * 1000;
    tx.execute("INSERT INTO xorshift_runs(chat,run,seed,step,interval_ms,next_due) VALUES(?1,?2,?3,0,?4,?5)",
        params![chat, format!("{PREFIX}{event}"), seed, ms, now + ms])?;
    reply(tx, job, message!(messages, "xorshift.started", seed = seed, seconds = seconds), now)
}

pub(super) fn complete(tx: &Transaction<'_>, action: &CoreAction, result: &ActionResult, now: i64) -> Result<bool> {
    let CoreAction::SendMessage { event_id, chat_id, .. } = action else { return Ok(false); };
    if !event_id.starts_with(PREFIX) {
        return Ok(false);
    }
    if !matches!(result.status, DeliveryStatus::Sent) {
        // 結果不明の送信を再実行せず、失敗が続くときは生成頻度を抑える。
        tx.execute("UPDATE xorshift_runs SET next_due=max(next_due,?3) WHERE chat=?1 AND run=?2",
            params![chat_id, event_id, now + RETRY_MS])?;
    }
    Ok(true)
}

impl Runtime {
    pub(crate) async fn xorshift_loop(&self) {
        loop {
            let notified = self.wake.notified();
            tokio::pin!(notified);
            notified.as_mut().enable();
            if self.cancel.is_cancelled() { return; }
            let next = match self.xorshift_tick(crate::now_ms()) {
                Ok(next) => next,
                Err(error) => {
                    eprintln!("Xorshift tick: {error}");
                    Some(crate::now_ms() + RETRY_MS)
                }
            };
            if let Some(deadline) = next {
                tokio::select! {
                    _ = self.cancel.cancelled() => return,
                    _ = notified => {},
                    _ = tokio::time::sleep(std::time::Duration::from_millis((deadline - crate::now_ms()).max(1) as u64)) => {},
                }
            } else {
                tokio::select! { _ = self.cancel.cancelled() => return, _ = notified => {} }
            }
        }
    }

    fn xorshift_tick(&self, now: i64) -> Result<Option<i64>> {
        let mut db = self.database.lock().map_err(|_| "DatabaseLock")?;
        let tx = db.transaction()?;
        let runs = tx.prepare("SELECT chat,run,seed,step,interval_ms,next_due FROM xorshift_runs ORDER BY next_due")?
            .query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?, r.get::<_, u32>(2)?,
                r.get::<_, i64>(3)?, r.get::<_, i64>(4)?, r.get::<_, i64>(5)?)))?
            .collect::<std::result::Result<Vec<_>, _>>()?;
        let mut next = now + RETRY_MS;
        let mut queued = false;
        let mut pending = None;
        for (chat, run, seed, step, interval, due) in &runs {
            if crate::permissions::stopped(&tx, chat)? {
                continue;
            }
            if *due > now {
                next = next.min(*due);
                continue;
            }
            if pending.is_none() {
                pending = Some(crate::skd::pending_count(&tx)?);
            }
            let count = pending.as_mut().unwrap();
            // 過去周期を一括送信せず、未配送は各トーク最大1件。満杯の間はseedも進めない。
            if *count >= crate::MAX_ACTIONS - 32 || tx.query_row(
                "SELECT EXISTS(SELECT 1 FROM actions WHERE event_id=?1 AND status IN ('queued','claimed','sending'))",
                [run], |r| r.get::<_, bool>(0))? {
                next = next.min(now + 1000);
                continue;
            }
            let seed = next_seed(*seed);
            let step = step.checked_add(1).ok_or("XorshiftStepLimit")?;
            let due = now + interval;
            tx.execute("UPDATE xorshift_runs SET seed=?2,step=?3,next_due=?4 WHERE chat=?1",
                params![chat, seed, step, due])?;
            insert_action(&tx, &CoreAction::SendMessage {
                action_id: format!("{run}:{step}"), event_id: run.clone(), chat_id: chat.clone(),
                related_message_id: String::new(), text: format!("{step}: {seed}"), emojis: None,
                thread_root_id: None, thread_contents: None, image_url: None, attachment: None,
                mention: None, replace_message_id: None, is_prompt: false, created_at_ms: now,
            }, now)?;
            *count += 1;
            queued = true;
            next = next.min(due);
        }
        // 同じtransactionで次のseedと配送予約を確定し、再起動でも二重進行させない。
        tx.commit()?;
        if queued {
            self.wake.notify_waiters();
        }
        Ok((!runs.is_empty()).then_some(next))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn calculation_and_bounds() {
        assert_eq!(calculate(&["1", "1"]).unwrap(), "1: 268476417");
        assert_eq!(calculate(&["1", "1〜5"]).unwrap(),
            "1: 268476417\n2: 1157628417\n3: 1158709409\n4: 269814307\n5: 672445067");
        assert_eq!(calculate(&["4294967295", "0"]).unwrap(), "0: 4294967295");
        assert_eq!(calculate(&["0", "4294967295"]).unwrap(), "4294967295: 0");
        for range in ["1〜50", "1～50", "1~50", "1-50", "4294967246〜4294967295"] {
            let body = calculate(&["4294967295", range]).unwrap();
            assert_eq!(body.lines().count(), 50);
            assert_eq!(crate::commands::split_text(&body).len(), 1);
        }
        for args in [["4294967296", "1"], ["-1", "1"], ["1", "-1"], ["1", "1〜51"],
            ["1", "5〜1"], ["1", "4294967296"], ["1", "1.5"]] {
            assert!(calculate(&args).is_none(), "{args:?}");
        }
        let mut seed = 123456789;
        for step in 0..1000 {
            assert_eq!(advance(123456789, step), seed);
            seed = next_seed(seed);
        }
        assert_eq!(advance(advance(1, 2_000_000_000), 2_000_000_000), advance(1, 4_000_000_000));
    }

    #[tokio::test]
    async fn admin_restart_and_stop() {
        let path = std::env::temp_dir().join(format!("kbc-xorshift-{}-{}", std::process::id(), crate::now_ms()));
        let open = || Runtime::open(serde_json::from_value(serde_json::json!({
            "databasePath":path.join("core.sqlite"),"ownerId":"xorshift-fixture",
            "contentDirectory":std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../content")
        })).unwrap()).unwrap();
        let runtime = open();
        let submit = |runtime: &Runtime, id: &str, text: &str| {
            runtime.submit_batch(serde_json::from_value(serde_json::json!({
                "protocolVersion":PROTOCOL_VERSION,"streamKey":"fixture","checkpoint":id,
                "baselineBeforeMs":null,"events":[{"type":"messageReceived","eventId":id,
                    "chatId":"mfixture","squareId":"sfixture","messageId":id,"text":text,
                    "senderId":"padmin","botMemberId":"pbot","createdAtMs":crate::now_ms()}]
            })).unwrap()).unwrap();
        };
        async fn context(runtime: &Runtime) {
            let action = tokio::time::timeout(std::time::Duration::from_secs(2), runtime.next_query_action()).await.unwrap().unwrap().unwrap();
            let CoreAction::OcApi { action_id, .. } = action else { panic!("expected query"); };
            runtime.mark_sending(&action_id).unwrap();
            runtime.complete_action(ActionResult {
                action_id, status: DeliveryStatus::Sent, code:"OK".into(), message_id:None,
                oc_result:Some(OcResult { context:Some(OcContext {
                    square_id:"sfixture".into(),chat_name:"fixture".into(),bot_member_id:"pbot".into(),
                    bot_role:"MEMBER".into(),authority:String::new(),
                    actor:OcMember { member_id:"padmin".into(),square_id:"sfixture".into(),name:"管理者".into(),
                        role:"MEMBER".into(),state:"JOINED".into(),revision:"1".into(),created_at_ms:None }
                }), ..Default::default() })
            }).unwrap();
        }
        async fn receive(runtime: &Runtime) -> String {
            let action = tokio::time::timeout(std::time::Duration::from_secs(2), runtime.next_action()).await.unwrap().unwrap().unwrap();
            let CoreAction::SendMessage { action_id, text, .. } = action else { panic!("expected delivery"); };
            runtime.mark_sending(&action_id).unwrap();
            runtime.complete_action(ActionResult {
                action_id,status:DeliveryStatus::Sent,code:"OK".into(),message_id:Some("reply".into()),oc_result:None
            }).unwrap();
            text
        }
        fn state(runtime: &Runtime) -> Option<(u32,i64)> {
            runtime.database.lock().unwrap().query_row(
                "SELECT seed,step FROM xorshift_runs WHERE chat='mfixture'", [], |r| Ok((r.get(0)?,r.get(1)?))).optional().unwrap()
        }
        submit(&runtime, "calc", "o.xorshift 1 1〜5");
        assert_eq!(receive(&runtime).await, calculate(&["1","1〜5"]).unwrap());
        submit(&runtime, "a", "o.xorshift mes 1 1");
        context(&runtime).await;
        assert_eq!(state(&runtime), None);
        assert_eq!(receive(&runtime).await, message!(&runtime.content.messages, "common.bot_admin_only"));
        crate::permissions::set_role(&runtime.database.lock().unwrap(),"sfixture","mfixture","padmin","admin",false,("fixture",crate::now_ms())).unwrap();
        submit(&runtime, "b", "o.xorshift mes 1 1");
        context(&runtime).await;
        assert_eq!(state(&runtime), Some((1,0)));
        receive(&runtime).await;
        let then = crate::now_ms() + 2000;
        runtime.xorshift_tick(then).unwrap();
        runtime.xorshift_tick(then + 1000).unwrap();
        assert_eq!(state(&runtime), Some((268476417,1)));
        runtime.shutdown();
        drop(runtime);
        let runtime = open();
        assert_eq!(state(&runtime), Some((268476417,1)));
        // 再起動前に予約済みのseedを再生成せず、既存の予約を配送する。
        runtime.database.lock().unwrap().execute("UPDATE actions SET due=0 WHERE event_id='xorshift:b' AND status='queued'", []).unwrap();
        assert_eq!(receive(&runtime).await, "1: 268476417");
        runtime.xorshift_tick(then + 1000).unwrap();
        assert_eq!(state(&runtime), Some((1157628417,2)));
        submit(&runtime, "c", "o.xorshift mes del");
        context(&runtime).await;
        assert_eq!(state(&runtime), None);
        assert_eq!(runtime.database.lock().unwrap().query_row(
            "SELECT count(*) FROM actions WHERE event_id='xorshift:b' AND status='queued'",[],|r|r.get::<_,i64>(0)).unwrap(),0);
        assert_eq!(receive(&runtime).await, message!(&runtime.content.messages, "xorshift.stopped"));
        runtime.shutdown();
        drop(runtime);
        let _ = std::fs::remove_dir_all(path);
    }
}
