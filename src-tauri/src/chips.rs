//! 籌碼: OKX's trading statistics of a perpetual, for the panes under the chart. Open interest and the share of
//! accounts long come from OKX's statistics ("rubik") on a period of its own; funding is each settled rate.
//! Public endpoints only: no keys.
//!
//! OKX keeps the newest 1,440 rows of each statistics period (5 days of 5-minute rows, 4 years of days) and about
//! three months of funding. A row's time is the start of its period and its value is the one at the end of it
//! (the newest row: the value now).

use crate::okx::Client;
use serde::{Deserialize, Serialize};
use std::time::{Duration, Instant};
use tokio::sync::Mutex;

/// OKX's statistics periods (name, seconds): from 6 hours up on UTC boundaries ("utc"), plus the two on Hong Kong
/// boundaries for charts of those bars.
pub const PERIODS: &[(&str, i64)] = &[
    ("5m", 300),
    ("15m", 900),
    ("30m", 1800),
    ("1H", 3600),
    ("2H", 7200),
    ("4H", 14400),
    ("6H", 21600),
    ("12H", 43200),
    ("6Hutc", 21600),
    ("12Hutc", 43200),
    ("1Dutc", 86400),
    ("2Dutc", 172800),
    ("3Dutc", 259200),
    ("1Wutc", 604800),
];

pub fn valid_period(p: &str) -> bool {
    PERIODS.iter().any(|&(n, _)| n == p)
}

/// Rows per statistics request, and funding prints per request (OKX's limits).
pub const STAT_PAGE: usize = 100;
pub const FUNDING_PAGE: usize = 400;
/// The statistics endpoints allow 5 requests in 2 seconds per address: one request every 420 ms at most, for
/// every chart together.
const GAP: Duration = Duration::from_millis(420);

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Kind {
    /// Open interest: value in coins, usd in US dollars.
    Oi,
    /// Long / short account ratio: accounts with a net long over those with a net short.
    Ls,
    /// Funding: the rate settled at that time (time = the settlement).
    Funding,
}

impl Kind {
    pub fn parse(s: &str) -> Option<Self> {
        match s {
            "oi" => Some(Self::Oi),
            "ls" => Some(Self::Ls),
            "funding" => Some(Self::Funding),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct Point {
    /// UTC seconds: the start of the period (statistics) or the settlement (funding).
    pub time: i64,
    pub value: f64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub usd: Option<f64>,
}

/// One statistics row: [ts, ...] (strings). Open interest: [ts, contracts, coins, usd]; the ratio: [ts, ratio].
pub fn parse_stat(kind: Kind, r: &[String]) -> Option<Point> {
    let f = |i: usize| r.get(i).and_then(|s| s.parse::<f64>().ok()).filter(|v| v.is_finite());
    let ts: i64 = r.first()?.parse().ok()?;
    match kind {
        Kind::Oi => Some(Point { time: ts / 1000, value: f(2)?, usd: f(3) }),
        Kind::Ls => Some(Point { time: ts / 1000, value: f(1)?, usd: None }),
        Kind::Funding => None,
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawFunding {
    funding_time: String,
    #[serde(default)]
    realized_rate: String,
    #[serde(default)]
    funding_rate: String,
}

fn parse_funding(r: &RawFunding) -> Option<Point> {
    let ts: i64 = r.funding_time.parse().ok()?;
    let rate = r.realized_rate.parse::<f64>().ok().or_else(|| r.funding_rate.parse::<f64>().ok()).filter(|v| v.is_finite())?;
    Some(Point { time: ts / 1000, value: rate, usd: None })
}

/// Paces the statistics requests of every chart.
#[derive(Default)]
pub struct Chips {
    last: Mutex<Option<Instant>>,
}

impl Chips {
    async fn pace(&self) {
        let mut last = self.last.lock().await;
        if let Some(t) = *last {
            let wait = (t + GAP).saturating_duration_since(Instant::now());
            if !wait.is_zero() {
                tokio::time::sleep(wait).await;
            }
        }
        *last = Some(Instant::now());
    }

    /// One page, oldest first: the newest rows, or with `end_ms` the rows before that time.
    pub async fn get(&self, client: &Client, inst_id: &str, kind: Kind, period: &str, end_ms: Option<i64>) -> Result<Vec<Point>, String> {
        self.pace().await;
        let mut out: Vec<Point> = match kind {
            Kind::Funding => {
                let mut q = vec![("instId", inst_id.to_string()), ("limit", FUNDING_PAGE.to_string())];
                if let Some(e) = end_ms {
                    q.push(("after", e.to_string()));
                }
                let rows: Vec<RawFunding> = client.get("/api/v5/public/funding-rate-history", &q).await?;
                rows.iter().filter_map(parse_funding).collect()
            }
            Kind::Oi | Kind::Ls => {
                let path = if kind == Kind::Oi {
                    "/api/v5/rubik/stat/contracts/open-interest-history"
                } else {
                    "/api/v5/rubik/stat/contracts/long-short-account-ratio-contract"
                };
                let mut q = vec![("instId", inst_id.to_string()), ("period", period.to_string()), ("limit", STAT_PAGE.to_string())];
                if let Some(e) = end_ms {
                    q.push(("end", e.to_string()));
                }
                let rows: Vec<Vec<String>> = client.get(path, &q).await?;
                rows.iter().filter_map(|r| parse_stat(kind, r)).collect()
            }
        };
        if let Some(e) = end_ms {
            out.retain(|p| p.time * 1000 < e);
        }
        out.sort_by_key(|p| p.time);
        out.dedup_by_key(|p| p.time);
        Ok(out)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn row(v: &[&str]) -> Vec<String> {
        v.iter().map(|s| s.to_string()).collect()
    }

    #[test]
    fn parses_statistics_rows() {
        let oi = parse_stat(Kind::Oi, &row(&["1795449600000", "2998752.44", "29987.52", "1861742466.1"])).unwrap();
        assert_eq!(oi, Point { time: 1795449600, value: 29987.52, usd: Some(1861742466.1) });
        let ls = parse_stat(Kind::Ls, &row(&["1795449600000", "2.378"])).unwrap();
        assert_eq!(ls, Point { time: 1795449600, value: 2.378, usd: None });
        assert!(parse_stat(Kind::Ls, &row(&["x", "2"])).is_none());
        assert!(parse_stat(Kind::Oi, &row(&["1795449600000", "1"])).is_none());
        assert!(parse_stat(Kind::Ls, &row(&["1795449600000", "NaN"])).is_none());
    }

    #[test]
    fn parses_funding() {
        let r = RawFunding { funding_time: "1795449600000".into(), realized_rate: "0.0000325".into(), funding_rate: "0.0001".into() };
        assert_eq!(parse_funding(&r).unwrap().value, 0.0000325);
        let r = RawFunding { funding_time: "1795449600000".into(), realized_rate: "".into(), funding_rate: "-0.0002".into() };
        assert_eq!(parse_funding(&r).unwrap(), Point { time: 1795449600, value: -0.0002, usd: None });
    }

    #[test]
    fn checks_names() {
        assert!(valid_period("5m") && valid_period("1Dutc") && valid_period("12H"));
        assert!(!valid_period("1m") && !valid_period("1D") && !valid_period(""));
        assert_eq!(Kind::parse("oi"), Some(Kind::Oi));
        assert_eq!(Kind::parse("funding"), Some(Kind::Funding));
        assert_eq!(Kind::parse("taker"), None);
    }
}
