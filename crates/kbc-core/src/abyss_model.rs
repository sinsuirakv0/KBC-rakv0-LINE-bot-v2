use chrono::{DateTime, FixedOffset, Utc};
use serde::{Deserialize, Serialize};

pub(crate) const HOUR_MS: i64 = 3_600_000;
pub(crate) const CACHE_MS: i64 = 600_000;
const DEFAULT_SOURCE_URL: &str = "https://kbc-rakv0.pages.dev/api/ranking/abyss-border";

// UTCとJSTは整数時間差なので、同じ境界が毎時00分になる。
pub(crate) fn hourly_slot(now: i64) -> Option<i64> {
    (now.rem_euclid(HOUR_MS) < 60_000).then_some(now.div_euclid(HOUR_MS))
}
pub(crate) fn until_next_hour(now: i64) -> u64 {
    (HOUR_MS - now.rem_euclid(HOUR_MS)) as u64
}
pub(crate) fn event_in_slot(event: &str, now: i64) -> bool {
    let hour = event
        .split(':')
        .nth(3)
        .and_then(|part| part.parse::<i64>().ok());
    hour.is_some() && hour == hourly_slot(now)
}
const PERCENTILES: [u8; 15] = [100, 90, 80, 70, 60, 50, 40, 30, 20, 10, 5, 4, 3, 2, 1];

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) enum Region {
    Jp,
    En,
    Kr,
    Tw,
}

impl Region {
    pub(crate) const ALL: [Self; 4] = [Self::Jp, Self::En, Self::Kr, Self::Tw];
    pub(crate) fn parse(value: &str) -> Option<Self> {
        match value.to_ascii_lowercase().as_str() {
            "jp" => Some(Self::Jp),
            "en" => Some(Self::En),
            "kr" => Some(Self::Kr),
            "tw" => Some(Self::Tw),
            _ => None,
        }
    }
    pub(crate) fn key(self) -> &'static str {
        match self {
            Self::Jp => "jp",
            Self::En => "en",
            Self::Kr => "kr",
            Self::Tw => "tw",
        }
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) enum BorderCommand {
    Show(Region),
    Set(Region),
    Del(Region),
    Help,
}

pub(crate) fn parse_args(args: &[String]) -> BorderCommand {
    match args {
        [] => BorderCommand::Show(Region::Jp),
        [one] if one.eq_ignore_ascii_case("set") => BorderCommand::Set(Region::Jp),
        [one] if one.eq_ignore_ascii_case("del") => BorderCommand::Del(Region::Jp),
        [one] => Region::parse(one)
            .map(BorderCommand::Show)
            .unwrap_or(BorderCommand::Help),
        [op, region] => {
            let (operation, selected) = if let Some(region) = Region::parse(region) {
                (op.as_str(), region)
            } else if let Some(region) = Region::parse(op) {
                (args[1].as_str(), region)
            } else {
                return BorderCommand::Help;
            };
            match operation.to_ascii_lowercase().as_str() {
                "set" => BorderCommand::Set(selected),
                "del" => BorderCommand::Del(selected),
                _ => BorderCommand::Help,
            }
        }
        _ => BorderCommand::Help,
    }
}

#[derive(Clone, Debug, Eq, PartialEq, Deserialize, Serialize)]
pub(crate) struct RegionState {
    pub(crate) active: bool,
    pub(crate) snapshot: Option<Feed>,
}

impl RegionState {
    fn valid(&self, now: i64) -> bool {
        self.snapshot
            .as_ref()
            .is_none_or(|feed| self.active && feed.valid(now))
    }
    pub(crate) fn format(&self, region: Region, now: i64) -> String {
        if !self.active {
            return format!(
                "グランドアビス ({}) 開催期間外・待機中",
                region.key().to_ascii_uppercase()
            );
        }
        self.snapshot
            .as_ref()
            .map(|feed| feed.format(region, now))
            .unwrap_or_else(|| {
                format!(
                    "グランドアビス ({}) ボーダー確認待ち",
                    region.key().to_ascii_uppercase()
                )
            })
    }
}

#[derive(Clone, Debug, Eq, PartialEq, Deserialize, Serialize)]
pub(crate) struct RegionalFeed {
    regions: Regions,
}

#[derive(Clone, Debug, Eq, PartialEq, Deserialize, Serialize)]
struct Regions {
    jp: RegionState,
    en: RegionState,
    kr: RegionState,
    tw: RegionState,
}

impl RegionalFeed {
    pub(crate) fn state(&self, region: Region) -> &RegionState {
        match region {
            Region::Jp => &self.regions.jp,
            Region::En => &self.regions.en,
            Region::Kr => &self.regions.kr,
            Region::Tw => &self.regions.tw,
        }
    }
    pub(crate) fn valid(&self, now: i64) -> bool {
        Region::ALL
            .into_iter()
            .all(|region| self.state(region).valid(now))
    }
}

#[derive(Clone, Debug, Eq, PartialEq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Border {
    percentile: u8,
    floor: Option<u16>,
    remaining_characters: Option<u16>,
}

#[derive(Clone, Debug, Eq, PartialEq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Snapshot {
    pub(crate) observed_at_ms: i64,
    borders: Vec<Border>,
}

#[derive(Clone, Debug, Eq, PartialEq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Feed {
    pub(crate) ranking_id: u64,
    pub(crate) current: Snapshot,
    pub(crate) previous: Option<Snapshot>,
}

impl Snapshot {
    fn valid(&self) -> bool {
        self.observed_at_ms > 0
            && DateTime::<Utc>::from_timestamp_millis(self.observed_at_ms).is_some()
            && !self.borders.is_empty()
            && self.borders.len() <= PERCENTILES.len()
            && self.borders.iter().enumerate().all(|(idx, border)| {
                PERCENTILES.contains(&border.percentile)
                    && !self.borders[..idx]
                        .iter()
                        .any(|other| other.percentile == border.percentile)
                    && border.floor.is_none_or(|floor| (1..=100).contains(&floor))
                    && border
                        .remaining_characters
                        .is_none_or(|count| border.floor.is_some() && count <= 999)
            })
    }
}

impl Feed {
    pub(crate) fn valid(&self, now: i64) -> bool {
        self.ranking_id > 0
            && self.current.valid()
            && self.current.observed_at_ms <= now
            && self.previous.as_ref().is_none_or(|previous| {
                previous.valid() && previous.observed_at_ms < self.current.observed_at_ms
            })
    }

    pub(crate) fn format(&self, region: Region, now: i64) -> String {
        let time = DateTime::<Utc>::from_timestamp_millis(self.current.observed_at_ms)
            .map(|date| {
                date.with_timezone(&FixedOffset::east_opt(9 * 3600).unwrap())
                    .format("%m/%d %H:%M JST")
                    .to_string()
            })
            .unwrap_or_default();
        let previous = self.previous.as_ref().filter(|previous| {
            let elapsed = self.current.observed_at_ms - previous.observed_at_ms;
            (HOUR_MS - CACHE_MS..=HOUR_MS + CACHE_MS).contains(&elapsed)
        });
        let comparison = previous
            .map(|previous| {
                let minutes = (self.current.observed_at_ms - previous.observed_at_ms) / 60_000;
                format!("比較: {minutes}分前")
            })
            .unwrap_or_else(|| "比較対象なし".into());
        let mut lines = vec![format!(
            "グランドアビス ボーダー ({})\n取得: {time}\n{comparison}",
            region.key().to_ascii_uppercase()
        )];
        if now - self.current.observed_at_ms >= HOUR_MS {
            lines.push("※1時間以上前の取得結果".into());
        }
        for percentile in PERCENTILES {
            let current = self
                .current
                .borders
                .iter()
                .find(|row| row.percentile == percentile);
            let old = previous.and_then(|snapshot| {
                snapshot
                    .borders
                    .iter()
                    .find(|row| row.percentile == percentile)
            });
            let Some(floor) = current.and_then(|row| row.floor) else {
                lines.push(format!("{percentile}% 未確認"));
                continue;
            };
            let floor_delta = old
                .and_then(|row| row.floor)
                .map(|value| delta(floor, value, "層"))
                .unwrap_or_default();
            let remaining = match current.and_then(|row| row.remaining_characters) {
                Some(count) => {
                    let change = old
                        .and_then(|row| row.remaining_characters)
                        .map(|value| delta(count, value, "体"))
                        .unwrap_or_default();
                    format!(" / 残{count}体{change}")
                }
                None => " / 残キャラ未確認".into(),
            };
            lines.push(format!("{percentile}% {floor}層{floor_delta}{remaining}"));
        }
        lines.join("\n")
    }
}

fn delta(current: u16, previous: u16, unit: &str) -> String {
    let difference = i32::from(current) - i32::from(previous);
    match difference.cmp(&0) {
        std::cmp::Ordering::Greater => format!(" ▲{difference}{unit}"),
        std::cmp::Ordering::Less => format!(" ▼{}{unit}", -difference),
        std::cmp::Ordering::Equal => format!(" ±0{unit}"),
    }
}

pub(crate) fn source_url() -> Option<String> {
    let value = std::env::var("KBC_ABYSS_BORDER_URL")
        .ok()
        .filter(|value| !value.trim().is_empty())
        .unwrap_or_else(|| DEFAULT_SOURCE_URL.to_owned());
    let url = reqwest::Url::parse(&value).ok()?;
    (url.scheme() == "https"
        && matches!(
            url.host_str(),
            Some("kbc-rakv0.pages.dev" | "kbc-rakv0.vercel.app")
        )
        && url.username().is_empty()
        && url.password().is_none()
        && url.port().is_none()
        && url.fragment().is_none()
        && url.path() != "/api/ranking/submit-test")
        .then(|| url.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn hourly_slots_are_strict() {
        assert_eq!(hourly_slot(HOUR_MS), Some(1));
        assert_eq!(hourly_slot(HOUR_MS + 59_999), Some(1));
        assert_eq!(hourly_slot(HOUR_MS + 60_000), None);
        assert_eq!(until_next_hour(HOUR_MS + 60_000), 3_540_000);
        assert!(event_in_slot("abyss-border:jp:123:1", HOUR_MS + 1));
        assert!(!event_in_slot("abyss-border:jp:123:1", HOUR_MS + 60_000));
        assert!(!event_in_slot("abyss-border:jp:123:1", HOUR_MS * 2));
    }

    #[test]
    fn region_commands_and_inactive_status() {
        assert_eq!(parse_args(&[]), BorderCommand::Show(Region::Jp));
        assert_eq!(
            parse_args(&["set".into(), "EN".into()]),
            BorderCommand::Set(Region::En)
        );
        assert_eq!(
            parse_args(&["tw".into(), "del".into()]),
            BorderCommand::Del(Region::Tw)
        );
        assert_eq!(parse_args(&["fr".into()]), BorderCommand::Help);
        let state = RegionState {
            active: false,
            snapshot: None,
        };
        assert!(state.format(Region::Kr, 0).contains("KR"));
        assert!(state.format(Region::Kr, 0).contains("待機中"));
    }

    #[test]
    fn snapshot_deltas_and_missing_baseline() {
        let now = 1_800_000_000_000;
        let snapshot = |observed_at_ms, floor, remaining_characters| Snapshot {
            observed_at_ms,
            borders: vec![Border {
                percentile: 10,
                floor: Some(floor),
                remaining_characters: Some(remaining_characters),
            }],
        };
        let mut feed = Feed {
            ranking_id: 1,
            current: snapshot(now, 28, 13),
            previous: Some(snapshot(now - HOUR_MS, 26, 10)),
        };
        assert!(feed.valid(now));
        assert!(
            feed.format(Region::Jp, now)
                .contains("10% 28層 ▲2層 / 残13体 ▲3体")
        );
        feed.previous = None;
        assert!(!feed.format(Region::Jp, now).contains("▲"));
    }
}
