use crate::{messages::message, Result, Runtime};
use kbc_protocol::CoreEvent;
use rusqlite::Transaction;

// LINEの個人u / グループc / 旧ROOM rのMID。OCのm/s/pと混同しない。
pub(crate) fn is_chat(chat: &str) -> bool {
    let bytes = chat.as_bytes();
    bytes.len() == 33
        && matches!(bytes[0], b'u' | b'c' | b'r')
        && bytes[1..]
            .iter()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(b))
}

pub(crate) fn ingest(
    runtime: &Runtime,
    tx: &Transaction<'_>,
    event: &CoreEvent,
    now: i64,
) -> Result<bool> {
    let CoreEvent::MessageReceived {
        event_id,
        chat_id,
        message_id,
        sender_id,
        reply_to_message_id,
        text,
        ..
    } = event
    else {
        return Ok(true);
    };
    // OCの停止設定（全体停止を含む）を共有するが、OC管理APIは呼ばない。
    if crate::permissions::stopped(tx, chat_id)? {
        return Ok(true);
    }
    let Some(sender) = sender_id.as_deref().filter(|id| is_chat(id) && id.starts_with('u')) else {
        return Ok(true);
    };
    let Some(input) = text.trim().strip_prefix('!').or_else(|| text.trim().strip_prefix("o.")) else {
        return Ok(false);
    };
    let mut words = input.split_whitespace();
    let command = words.next().unwrap_or_default().to_ascii_lowercase();
    let args: Vec<String> = words.take(5).map(str::to_ascii_lowercase).collect();
    let catalog = &runtime.content.messages;
    let body = match (command.as_str(), args.as_slice()) {
        ("id", []) => message!(catalog, "talk.id_user", mid = sender),
        ("id", [name]) if name == "me" => message!(catalog, "talk.id_user", mid = sender),
        ("id", [name]) if name == "talk" => message!(catalog, "talk.id_chat", mid = chat_id),
        ("id", [name]) if name == "message" => message!(catalog, "id.message_info_02", target = message_id),
        ("id", [name]) if name == "reply" => reply_to_message_id.as_ref()
            .map(|id| message!(catalog, "talk.id_reply", target = id))
            .unwrap_or_else(|| message!(catalog, "talk.id_help").into()),
        ("id", _) => message!(catalog, "talk.id_help").into(),
        ("help", [name]) if name == "id" => message!(catalog, "talk.id_help").into(),
        ("xorshift", [name, ..]) if name == "mes" => message!(catalog, "talk.oc_only").into(),
        ("oc" | "bot" | "test" | "gmttmes" | "ai", _) => message!(catalog, "talk.oc_only").into(),
        ("help", [name]) if matches!(name.as_str(), "oc" | "bot" | "test") => message!(catalog, "talk.oc_only").into(),
        // 通常トークでは参加者が現在のトークの通知だけ設定できる。別トークやOCの設定は変更しない。
        ("pushsetting", _) if !args.is_empty() => crate::store_update::configure(runtime, tx, event, &args)?,
        _ => return Ok(false),
    };
    runtime.enqueue_responses(tx, event_id, chat_id, vec![(body, now, None)], None, now)?;
    Ok(true)
}

#[cfg(test)]
mod tests {
    use super::is_chat;

    #[test]
    fn talk_mid_does_not_match_square() {
        for prefix in ['u', 'c', 'r'] {
            assert!(is_chat(&format!("{prefix}{}", "a".repeat(32))));
        }
        for prefix in ['m', 'p', 's', 't'] {
            assert!(!is_chat(&format!("{prefix}{}", "a".repeat(32))));
        }
        assert!(!is_chat("chat"));
    }
}
