//! 準備Workerから最新報酬を取得し、共通のEventData Session/スレッド配送へ渡す。
mod model;

use crate::{
    Result,
    assets::AssetService,
    messages::{Messages, message},
};
use super::{Output, Selection};
use model::{BASE, Data, Query};

pub(super) async fn run(
    http: &AssetService,
    messages: &Messages,
    arguments: &[String],
    selectable: bool,
) -> Result<Output> {
    let Some(query) = Query::parse(arguments) else {
        return Ok(Output::text(vec![message!(messages, "userrank.usage").into()]));
    };
    // 本文をキャッシュせず毎回、共通HTTP枠で公開中の統合データを読み直す。
    let csv_url = format!("{BASE}/Data/rankGift.csv");
    let names_url = format!("{BASE}/res/GatyaitemName.csv");
    let descriptions_url = format!("{BASE}/res/rankGiftMessage.tsv");
    let (csv, names, descriptions) = tokio::try_join!(
        http.get_text(&csv_url),
        http.get_text(&names_url),
        http.get_text(&descriptions_url),
    )?;
    let data = Data::parse(&csv, &names, &descriptions)?;
    let (start, end) = match query {
        Query::Index => {
            let pages = data.pages();
            let title = message!(messages, "userrank.title");
            let index = pages.iter().map(|p| p.label()).collect::<Vec<_>>().join("\n");
            let mut body = format!("{title}\n{index}");
            if selectable {
                body.push_str(message!(messages, "userrank.select_hint"));
            }
            if body.encode_utf16().count() > 1500 {
                // Sessionの1投稿上限を維持。表示は分割し、直接指定で利用できる。
                let parts = crate::commands::split_text(&format!("{title}\n{index}\n{}", message!(messages, "userrank.selection_unavailable")));
                if parts.len() > 32 {
                    return Err("UserrankIndexLimit".into());
                }
                return Ok(Output::text(parts));
            }
            return Ok(Output {
                messages: vec![body],
                selection: selectable.then(|| Selection {
                    kind: "userrank".into(),
                    choices: pages.iter().map(|p| i64::from(p.number)).collect(),
                    push: None,
                }),
            });
        }
        Query::Page(number) => {
            let Some(page) = data.page(number) else {
                return Ok(Output::text(vec![message!(messages, "userrank.invalid_page").into()]));
            };
            (page.start, page.end)
        }
        Query::Range(start, end) => (start, end),
    };
    let mut parts = vec![message!(messages, "userrank.root", start = start, end = end)];
    let contents = crate::commands::split_text(&data.range(start, end));
    if contents.len() > crate::skd::MAX_THREAD_MESSAGES {
        return Err("UserrankResponseLimit".into());
    }
    parts.extend(contents);
    // finish_event_dataは最初を親、残りをスレッド本文として登録する。
    Ok(Output::text(parts))
}

pub(super) fn selected(input: &str, choices: &[i64]) -> Option<String> {
    let Query::Page(page) = Query::parse(&[input.trim().to_owned()])? else {
        return None;
    };
    choices.contains(&i64::from(page)).then(|| format!("p{page}"))
}

#[cfg(test)]
mod tests {
    use super::selected;

    #[test]
    fn selects_only_page_numbers_in_the_prompt() {
        assert_eq!(selected("p2", &[1, 2, 3]).as_deref(), Some("p2"));
        assert_eq!(selected("2", &[1, 2, 3]), None);
        assert_eq!(selected("p4", &[1, 2, 3]), None);
    }
}
