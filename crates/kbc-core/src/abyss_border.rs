// 共通の読み取り専用ボーダーJSONを参照する。ネットワークをDB transaction内で待たない。
use crate::abyss_model::{
    BorderCommand, CACHE_MS, HOUR_MS, Region, RegionalFeed, event_in_slot, hourly_slot, parse_args,
    source_url, until_next_hour,
};
use crate::{Result, Runtime, messages::message};
use kbc_protocol::CoreEvent;
use rusqlite::{Connection, OptionalExtension, Transaction, params};
use std::time::Duration;

const MAX_SUBSCRIPTIONS: i64 = 64;
const MAX_REQUESTS: i64 = 64;
const RETRY_MS: i64 = 60_000;

pub(crate) fn initialize(db: &Connection) -> Result<()> {
    db.execute_batch(
        "CREATE TABLE IF NOT EXISTS abyss_border_subscriptions(chat TEXT NOT NULL, region TEXT NOT NULL, next_hour INTEGER NOT NULL, PRIMARY KEY(chat, region));
         CREATE TABLE IF NOT EXISTS abyss_border_requests(event TEXT PRIMARY KEY, chat TEXT NOT NULL, region TEXT NOT NULL, requested INTEGER NOT NULL, UNIQUE(chat, region));
         CREATE TABLE IF NOT EXISTS abyss_border_cache(id INTEGER PRIMARY KEY CHECK(id=1), fetched INTEGER NOT NULL, payload TEXT NOT NULL);",
    )?;
    Ok(())
}

pub(crate) fn active(db: &Connection, chat: &str, event: &str) -> Result<bool> {
    if !event_in_slot(event, crate::now_ms()) {
        return Ok(false);
    }
    let Some(region) = event.split(':').nth(1).and_then(Region::parse) else {
        return Ok(false);
    };
    Ok(db.query_row(
        "SELECT EXISTS(SELECT 1 FROM abyss_border_subscriptions WHERE chat=?1 AND region=?2)",
        params![chat, region.key()],
        |r| r.get(0),
    )?)
}

pub(crate) fn args(text: &str) -> Option<Vec<String>> {
    let text = text.trim();
    let mut words = text
        .strip_prefix("o.")
        .or_else(|| text.strip_prefix('!'))?
        .split_whitespace();
    if !words.next()?.eq_ignore_ascii_case("abyssborder") {
        return None;
    }
    Some(words.take(3).map(str::to_ascii_lowercase).collect())
}

pub(crate) fn configure(
    runtime: &Runtime,
    tx: &Transaction<'_>,
    chat: &str,
    region: Region,
    enabled: bool,
    now: i64,
) -> Result<String> {
    let catalog = &runtime.content.messages;
    if enabled {
        if source_url().is_none() {
            return Ok(message!(catalog, "abyssborder.unconfigured").into());
        }
        let exists: bool = tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM abyss_border_subscriptions WHERE chat=?1 AND region=?2)",
            params![chat, region.key()],
            |r| r.get(0),
        )?;
        if !exists
            && tx.query_row("SELECT count(*) FROM abyss_border_subscriptions", [], |r| {
                r.get::<_, i64>(0)
            })? >= MAX_SUBSCRIPTIONS
        {
            return Ok(message!(catalog, "abyssborder.capacity").into());
        }
        tx.execute(
            "INSERT OR IGNORE INTO abyss_border_subscriptions VALUES(?1,?2,?3)",
            params![chat, region.key(), now / HOUR_MS],
        )?;
        runtime.abyss_border_wake.notify_one();
        Ok(message!(
            catalog,
            "abyssborder.started",
            region = region.key().to_ascii_uppercase()
        )
        .into())
    } else {
        tx.execute(
            "DELETE FROM abyss_border_subscriptions WHERE chat=?1 AND region=?2",
            params![chat, region.key()],
        )?;
        tx.execute(
            "DELETE FROM actions WHERE chat=?1 AND event_id LIKE ?2 AND status='queued'",
            params![chat, format!("abyss-border:{}:%", region.key())],
        )?;
        runtime.abyss_border_wake.notify_one();
        Ok(message!(
            catalog,
            "abyssborder.stopped",
            region = region.key().to_ascii_uppercase()
        )
        .into())
    }
}

fn cached(db: &Connection, now: i64) -> Result<Option<RegionalFeed>> {
    let row: Option<(i64, String)> = db
        .query_row(
            "SELECT fetched,payload FROM abyss_border_cache WHERE id=1",
            [],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()?;
    Ok(row.and_then(|(fetched, payload)| {
        if !(0..CACHE_MS).contains(&(now - fetched)) {
            return None;
        }
        serde_json::from_str::<RegionalFeed>(&payload)
            .ok()
            .filter(|feed| feed.valid(now))
    }))
}

pub(crate) fn handle(
    runtime: &Runtime,
    tx: &Transaction<'_>,
    event: &CoreEvent,
    now: i64,
) -> Result<bool> {
    let CoreEvent::MessageReceived {
        text,
        event_id,
        chat_id,
        ..
    } = event
    else {
        return Ok(false);
    };
    let Some(args) = args(text) else {
        return Ok(false);
    };
    let catalog = &runtime.content.messages;
    let command = parse_args(&args);
    let reply = if let BorderCommand::Show(region) = command {
        if source_url().is_none() {
            message!(catalog, "abyssborder.unconfigured").into()
        } else if let Some(feed) = cached(tx, now)? {
            feed.state(region).format(region, now)
        } else {
            let exists: bool = tx.query_row(
                "SELECT EXISTS(SELECT 1 FROM abyss_border_requests WHERE chat=?1 AND region=?2)",
                params![chat_id, region.key()],
                |r| r.get(0),
            )?;
            if exists
                || tx.query_row("SELECT count(*) FROM abyss_border_requests", [], |r| {
                    r.get::<_, i64>(0)
                })? >= MAX_REQUESTS
            {
                message!(catalog, "abyssborder.busy").into()
            } else {
                tx.execute(
                    "INSERT INTO abyss_border_requests VALUES(?1,?2,?3,?4)",
                    params![event_id, chat_id, region.key(), now],
                )?;
                runtime.abyss_border_wake.notify_one();
                return Ok(true);
            }
        }
    } else if matches!(command, BorderCommand::Set(_) | BorderCommand::Del(_)) {
        // OCの管理操作は既存OC Contextの確認後に実行する。通常TalkにはBOT管理権限がない。
        message!(catalog, "talk.oc_only").into()
    } else {
        runtime
            .content
            .command_help("abyssborder")
            .unwrap_or_default()
    };
    runtime.enqueue_responses(tx, event_id, chat_id, vec![(reply, now, None)], None, now)?;
    Ok(true)
}

impl Runtime {
    pub(crate) async fn abyss_border_loop(&self) {
        let mut retry_after = 0;
        let mut last_hourly_fetch = None;
        loop {
            let notified = self.abyss_border_wake.notified();
            tokio::pin!(notified);
            notified.as_mut().enable();
            if self.cancel.is_cancelled() {
                return;
            }
            let now = crate::now_ms();
            let needed = self.abyss_border_needed(now);
            let delay = match needed {
                Ok((false, false)) => None,
                Ok((false, true)) => Some(until_next_hour(now) as i64),
                Ok((true, _)) => {
                    let slot = hourly_slot(now).filter(|hour| Some(*hour) != last_hourly_fetch);
                    let force = slot.is_some();
                    if force {
                        last_hourly_fetch = slot;
                    }
                    let result = if now < retry_after && !force {
                        Err("AbyssBorderRetryBackoff".into())
                    } else {
                        tokio::select! {
                            _ = self.cancel.cancelled() => return,
                            value = self.refresh_abyss_border(force) => value,
                        }
                    };
                    if result.is_err() && now >= retry_after {
                        retry_after = crate::now_ms() + RETRY_MS;
                    }
                    let now = crate::now_ms();
                    if let Err(error) = self.deliver_abyss_border(result.as_ref().ok(), now) {
                        eprintln!("Abyss border delivery: {error}");
                    }
                    // 手動リクエストと次の毎時00分のうち早い方で起床する。
                    Some(RETRY_MS.min(until_next_hour(now) as i64))
                }
                Err(error) => {
                    eprintln!("Abyss border check: {error}");
                    Some(RETRY_MS)
                }
            };
            if let Some(ms) = delay {
                tokio::select! {
                    _ = self.cancel.cancelled() => return,
                    _ = notified => {},
                    _ = tokio::time::sleep(Duration::from_millis(ms as u64)) => {},
                }
            } else {
                tokio::select! { _ = self.cancel.cancelled() => return, _ = notified => {} }
            }
        }
    }

    fn abyss_border_needed(&self, now: i64) -> Result<(bool, bool)> {
        let db = self.database.lock().map_err(|_| "DatabaseLock")?;
        let pending: bool = db.query_row(
            "SELECT EXISTS(SELECT 1 FROM abyss_border_requests)",
            [],
            |r| r.get(0),
        )?;
        let subscribed: bool = db.query_row(
            "SELECT EXISTS(SELECT 1 FROM abyss_border_subscriptions)",
            [],
            |r| r.get(0),
        )?;
        let due: bool = db.query_row(
            "SELECT EXISTS(SELECT 1 FROM abyss_border_subscriptions s WHERE next_hour<=?1 AND NOT EXISTS(SELECT 1 FROM bot_stops WHERE chat='*' OR chat=s.chat))",
            [now/HOUR_MS], |r| r.get(0))?;
        Ok((pending || (hourly_slot(now).is_some() && due), subscribed))
    }

    async fn refresh_abyss_border(&self, force: bool) -> Result<RegionalFeed> {
        if !force {
            let db = self.database.lock().map_err(|_| "DatabaseLock")?;
            if let Some(feed) = cached(&db, crate::now_ms())? {
                return Ok(feed);
            }
        }
        let url = source_url().ok_or("AbyssBorderSourceNotConfigured")?;
        let text = self.assets.get_text(&url).await?;
        let feed: RegionalFeed = serde_json::from_str(&text)?;
        let now = crate::now_ms();
        if !feed.valid(now) {
            return Err("InvalidAbyssBorderFeed".into());
        }
        self.database.lock().map_err(|_| "DatabaseLock")?.execute(
            "INSERT INTO abyss_border_cache VALUES(1,?1,?2) ON CONFLICT(id) DO UPDATE SET fetched=excluded.fetched,payload=excluded.payload",
            params![now, serde_json::to_string(&feed)?],
        )?;
        Ok(feed)
    }

    fn deliver_abyss_border(&self, feed: Option<&RegionalFeed>, now: i64) -> Result<()> {
        let mut db = self.database.lock().map_err(|_| "DatabaseLock")?;
        let tx = db.transaction()?;
        let hour = now / HOUR_MS;
        let mut pending = crate::skd::pending_count(&tx)?;
        let requests = tx
            .prepare(
                "SELECT event,chat,region,requested FROM abyss_border_requests ORDER BY requested",
            )?
            .query_map([], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, String>(2)?,
                    r.get::<_, i64>(3)?,
                ))
            })?
            .collect::<std::result::Result<Vec<_>, _>>()?;
        let catalog = &self.content.messages;
        for (event, chat, region, requested) in requests {
            let region = Region::parse(&region).ok_or("InvalidAbyssRegion")?;
            if now - requested > 120_000 || crate::permissions::stopped(&tx, &chat)? {
                tx.execute("DELETE FROM abyss_border_requests WHERE event=?1", [&event])?;
                continue;
            }
            if pending >= crate::MAX_ACTIONS - 32 {
                break;
            }
            let body = feed
                .map(|f| f.state(region).format(region, now))
                .unwrap_or_else(|| message!(catalog, "abyssborder.failed").into());
            self.enqueue_responses(&tx, &event, &chat, vec![(body, now, None)], None, now)?;
            pending += 1;
            tx.execute("DELETE FROM abyss_border_requests WHERE event=?1", [&event])?;
        }
        if let Some(feeds) = feed.filter(|_| hourly_slot(now).is_some()) {
            let targets = tx
                .prepare("SELECT chat,region FROM abyss_border_subscriptions WHERE next_hour<=?1")?
                .query_map([hour], |r| {
                    Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))
                })?
                .collect::<std::result::Result<Vec<_>, _>>()?;
            for (chat, region) in targets {
                let region = Region::parse(&region).ok_or("InvalidAbyssRegion")?;
                let state = feeds.state(region);
                let Some(feed) = state.snapshot.as_ref().filter(|_| state.active) else {
                    tx.execute("UPDATE abyss_border_subscriptions SET next_hour=?3 WHERE chat=?1 AND region=?2", params![chat, region.key(), hour+1])?;
                    continue;
                };
                if crate::permissions::stopped(&tx, &chat)? {
                    continue;
                }
                if pending >= crate::MAX_ACTIONS - 32 {
                    break;
                }
                if tx.query_row("SELECT EXISTS(SELECT 1 FROM actions WHERE chat=?1 AND event_id LIKE ?2 AND status IN ('queued','claimed','sending'))", params![chat, format!("abyss-border:{}:%",region.key())], |r| r.get::<_, bool>(0))? { continue; }
                let event = format!(
                    "abyss-border:{}:{}:{hour}:{chat}",
                    region.key(),
                    feed.ranking_id
                );
                self.enqueue_responses(
                    &tx,
                    &event,
                    &chat,
                    vec![(feed.format(region, now), now, None)],
                    None,
                    now,
                )?;
                tx.execute("UPDATE abyss_border_subscriptions SET next_hour=?3 WHERE chat=?1 AND region=?2", params![chat, region.key(), hour+1])?;
                pending += 1;
            }
        }
        tx.commit()?;
        drop(db);
        self.wake.notify_waiters();
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn abyss_border_hourly_outbox_is_idempotent_across_restart() {
        let path = std::env::temp_dir().join(format!(
            "kbc-abyss-border-{}-{}",
            std::process::id(),
            crate::now_ms()
        ));
        let open = || {
            Runtime::open(serde_json::from_value(serde_json::json!({
            "databasePath": path.join("core.sqlite"),
            "ownerId": "abyss-border-fixture",
            "contentDirectory": std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../content")
        })).unwrap()).unwrap()
        };
        let now = crate::now_ms().div_euclid(HOUR_MS) * HOUR_MS;
        let hour = now / HOUR_MS;
        let snapshot = serde_json::json!({
            "rankingId": 123,
            "current": {"observedAtMs": now-60_000, "borders": [
                {"percentile": 10, "floor": 28, "remainingCharacters": 13}
            ]},
            "previous": {"observedAtMs": now-HOUR_MS-60_000, "borders": [
                {"percentile": 10, "floor": 26, "remainingCharacters": 10}
            ]}
        });
        let feed: RegionalFeed = serde_json::from_value(serde_json::json!({"regions":{
            "jp":{"active":true,"snapshot":snapshot},
            "en":{"active":false,"snapshot":null},
            "kr":{"active":false,"snapshot":null},
            "tw":{"active":false,"snapshot":null}
        }}))
        .unwrap();
        let runtime = open();
        runtime
            .database
            .lock()
            .unwrap()
            .execute(
                "INSERT INTO abyss_border_subscriptions VALUES('mfixture','jp',?1)",
                [hour],
            )
            .unwrap();
        runtime
            .database
            .lock()
            .unwrap()
            .execute(
                "INSERT INTO abyss_border_subscriptions VALUES('mfixture','en',?1)",
                [hour],
            )
            .unwrap();
        runtime.deliver_abyss_border(Some(&feed), now).unwrap();
        drop(runtime);
        let runtime = open();
        runtime.deliver_abyss_border(Some(&feed), now).unwrap();
        let db = runtime.database.lock().unwrap();
        let (count, next_hour): (i64, i64) = db.query_row(
            "SELECT (SELECT count(*) FROM actions WHERE event_id LIKE 'abyss-border:%'),next_hour FROM abyss_border_subscriptions WHERE region='jp'",
            [], |row| Ok((row.get(0)?, row.get(1)?))
        ).unwrap();
        assert_eq!((count, next_hour), (1, hour + 1));
        let en_due: i64 = db
            .query_row(
                "SELECT next_hour FROM abyss_border_subscriptions WHERE region='en'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(en_due, hour + 1);
        drop(db);
        let mut resumed = serde_json::to_value(&feed).unwrap();
        resumed["regions"]["en"] = resumed["regions"]["jp"].clone();
        let resumed: RegionalFeed = serde_json::from_value(resumed).unwrap();
        runtime
            .deliver_abyss_border(Some(&resumed), now + HOUR_MS + 60_000)
            .unwrap();
        {
            let db = runtime.database.lock().unwrap();
            assert_eq!(
                db.query_row(
                    "SELECT count(*) FROM actions WHERE event_id LIKE 'abyss-border:%'",
                    [],
                    |row| row.get::<_, i64>(0)
                )
                .unwrap(),
                1
            );
        }
        runtime
            .deliver_abyss_border(Some(&resumed), now + 2 * HOUR_MS)
            .unwrap();
        let db = runtime.database.lock().unwrap();
        let count: i64 = db
            .query_row(
                "SELECT count(*) FROM actions WHERE event_id LIKE 'abyss-border:%'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(count, 2);
        drop(db);
        drop(runtime);
        std::fs::remove_dir_all(path).unwrap();
    }
}
