//! ユーザーランク報酬のCSV/TSV解釈。両Botで同じページ境界を使う。
use std::collections::BTreeMap;

pub(super) const BASE: &str =
    "https://raw.githubusercontent.com/sinsuirakv0/KBC-rakv0-assets/main/jp/Integrated-data";
const PAGE_INTERVAL: u32 = 2_000;
const MAX_ROWS: usize = 4096;

#[derive(Debug, PartialEq, Eq)]
pub(super) enum Query {
    Index,
    Page(u32),
    Range(u32, u32),
}

impl Query {
    pub(super) fn parse(args: &[String]) -> Option<Self> {
        if args.is_empty() {
            return Some(Self::Index);
        }
        if args.len() > 3 || args.iter().map(String::len).sum::<usize>() > 64 {
            return None;
        }
        let input = args.join("").to_ascii_lowercase();
        if let Some(value) = input.strip_prefix('p') {
            return number(value).filter(|n| *n > 0).map(Self::Page);
        }
        for separator in ['〜', '～', '~', '-'] {
            if let Some((start, end)) = input.split_once(separator) {
                let (start, end) = (number(start)?, number(end)?);
                return (start <= end).then_some(Self::Range(start, end));
            }
        }
        if args.len() != 1 {
            return None;
        }
        let rank = number(&input)?;
        Some(Self::Range(rank, rank))
    }
}

fn number(value: &str) -> Option<u32> {
    if value.is_empty() || !value.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    value.parse().ok()
}

#[derive(Clone, Copy, Debug)]
pub(super) struct Page {
    pub number: u32,
    pub start: u32,
    pub end: u32,
}
impl Page {
    pub(super) fn label(self) -> String {
        format!("p{} : {}〜{}", self.number, self.start, self.end)
    }
}

pub(super) struct Data {
    rows: BTreeMap<u32, String>,
}

impl Data {
    pub(super) fn parse(csv: &str, names: &str, messages: &str) -> Result<Self, &'static str> {
        // アイテムIDは行番号（0始まり）。空行も飛ばさない。
        let names: Vec<&str> = names
            .trim_start_matches('\u{feff}')
            .lines()
            .map(|line| line.split(',').next().unwrap_or_default().trim())
            .collect();
        let mut descriptions = BTreeMap::new();
        for line in messages.trim_start_matches('\u{feff}').lines() {
            let Some((body, comment)) = line.split_once("\t//") else {
                continue;
            };
            let Some((rank, _)) = comment.split_once('_') else {
                continue;
            };
            if let Some(rank) = number(rank) {
                descriptions.insert(rank, body);
            }
        }
        let mut rows = BTreeMap::new();
        for line in csv
            .trim_start_matches('\u{feff}')
            .lines()
            .filter(|s| !s.trim().is_empty())
        {
            let cells = line.split(',').map(str::trim).collect::<Vec<_>>();
            if cells.len() < 4 || cells.len() % 2 != 0 || cells.last() != Some(&"-1") {
                return Err("Invalid rankGift row");
            }
            let rank = number(cells[0])
                .filter(|n| *n > 0)
                .ok_or("Invalid rank")?;
            let mut rewards = Vec::new();
            let mut special = Vec::new();
            for pair in cells[1..cells.len() - 1].chunks_exact(2) {
                let id = number(pair[0]).ok_or("Invalid reward ID")?;
                let amount = number(pair[1]).ok_or("Invalid reward amount")?;
                if id >= 1000 {
                    special.push(format!("ID {id} ×{amount}"));
                } else {
                    let name = names.get(id as usize).copied().filter(|s| !s.is_empty());
                    rewards.push(match name {
                        Some(name) => format!("{name} ×{amount}"),
                        None => format!("ID {id} ×{amount}"),
                    });
                }
            }
            if !special.is_empty() {
                rewards.push(
                    descriptions
                        .get(&rank)
                        .and_then(|text| special_label(text))
                        .unwrap_or_else(|| format!("特殊報酬: {}", special.join(" / "))),
                );
            }
            if rows.insert(rank, rewards.join(" / ")).is_some() || rows.len() > MAX_ROWS {
                return Err("Duplicate or too many rankGift rows");
            }
        }
        if rows.is_empty() {
            return Err("Empty rankGift");
        }
        Ok(Self { rows })
    }

    pub(super) fn pages(&self) -> Vec<Page> {
        let min = *self.rows.first_key_value().expect("nonempty").0;
        let max = *self.rows.last_key_value().expect("nonempty").0;
        let mut pages = Vec::new();
        for &rank in self.rows.keys() {
            let number = (rank - 1) / PAGE_INTERVAL + 1;
            if pages.last().is_some_and(|p: &Page| p.number == number) {
                continue;
            }
            pages.push(Page {
                number,
                start: ((number - 1) * PAGE_INTERVAL + 1).max(min),
                end: number.saturating_mul(PAGE_INTERVAL).min(max),
            });
        }
        pages
    }

    pub(super) fn page(&self, number: u32) -> Option<Page> {
        self.pages().into_iter().find(|page| page.number == number)
    }

    pub(super) fn range(&self, start: u32, end: u32) -> String {
        let body = self
            .rows
            .range(start..=end)
            .map(|(rank, reward)| format!("{rank:>5} : {reward}"))
            .collect::<Vec<_>>()
            .join("\n");
        if body.is_empty() {
            "指定範囲に報酬はありません。".into()
        } else {
            body
        }
    }
}

// 表示文から分類と最終上限の事実だけを抽出する。増加数をアイテム個数として表示しない。
fn special_label(description: &str) -> Option<String> {
    if description.contains("にゃんコンボ") {
        let count: String = description.chars().take_while(char::is_ascii_digit).collect();
        return Some(if count.is_empty() {
            "にゃんコンボ解放".into()
        } else {
            format!("にゃんコンボ {count}種類解放")
        });
    }
    let (_, rest) = description.split_once('「')?;
    let (category, _) = rest.split_once('」')?;
    let category = if category == "？？？レア" {
        "伝説レア"
    } else {
        category
    };
    let exception = if description.contains("狂乱キャラと一部を除く") {
        "（狂乱・一部を除く）"
    } else if description.contains("一部を除く") {
        "（一部を除く）"
    } else {
        ""
    };
    let (prefix, tail) = if description.contains("プラス上限解放") {
        ("＋", description.split_once('＋')?.1)
    } else {
        ("Lv.", description.split_once("<br>レベル")?.1)
    };
    let level: String = tail.chars().take_while(char::is_ascii_digit).collect();
    (!level.is_empty()).then(|| format!("{category} 上限 {prefix}{level}{exception}"))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn parses_pages_and_special_rewards() {
        let data = Data::parse(
            "2000,4399,11,4398,1,-1\n10,0,1,-1\n2001,0,2,-1",
            "アイテム,説明\n",
            "「激レア」のプラス上限解放<br>＋20までパワーアップ可能\t//2000_2",
        )
        .unwrap();
        assert_eq!(
            data.pages().iter().map(|p| p.label()).collect::<Vec<_>>(),
            ["p1 : 10〜2000", "p2 : 2001〜2001"]
        );
        assert!(data.range(10, 2000).contains("激レア 上限 ＋20"));
        assert!(data.range(10, 2000).contains("アイテム ×1"));
        assert_eq!(
            Query::parse(&["100〜2000".into()]),
            Some(Query::Range(100, 2000))
        );
        assert_eq!(Query::parse(&["p2".into()]), Some(Query::Page(2)));
        assert_eq!(Query::parse(&["2000〜100".into()]), None);
        assert!(Data::parse("10,0,-1", "アイテム", "").is_err());
    }
}
