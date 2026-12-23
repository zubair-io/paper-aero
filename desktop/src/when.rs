//! When something was said, in words.
use jiff::{Timestamp, Zoned, tz::TimeZone};

/// A moment on the home, in milliseconds, as it reads here and now. Same wording as the web app's
/// `describeTime` in American English.
pub fn describe_time(at: i64) -> String {
    let zone = TimeZone::system();
    let at = Timestamp::from_millisecond(at).unwrap_or(Timestamp::UNIX_EPOCH);
    describe(&at.to_zoned(zone.clone()), &Timestamp::now().to_zoned(zone))
}

fn describe(at: &Zoned, now: &Zoned) -> String {
    let time = at.strftime("%-I:%M %p");
    let days = at
        .date()
        .until(now.date())
        .map_or(0, |passed| passed.get_days());
    match days {
        ..=0 => time.to_string(),
        1 => format!("Yesterday, {time}"),
        2..7 => format!("{}, {time}", at.strftime("%A")),
        _ if at.year() == now.year() => format!("{}, {time}", at.strftime("%B %-d")),
        _ => format!("{}, {time}", at.strftime("%B %-d, %Y")),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn read(at: &str, now: &str) -> String {
        let zoned = |words: &str| words.parse::<Zoned>().unwrap();
        describe(&zoned(at), &zoned(now))
    }

    #[test]
    fn says_the_day_only_when_it_is_not_today() {
        let now = "2026-12-23T00:30[America/New_York]";
        for (at, words) in [
            ("2026-12-23T00:05[America/New_York]", "12:05 AM"),
            ("2026-12-22T23:59[America/New_York]", "Yesterday, 11:59 PM"),
            ("2026-12-21T15:40[America/New_York]", "Monday, 3:40 PM"),
            ("2026-12-17T09:00[America/New_York]", "Thursday, 9:00 AM"),
            ("2026-12-16T09:00[America/New_York]", "December 16, 9:00 AM"),
            (
                "2025-12-31T12:00[America/New_York]",
                "December 31, 2025, 12:00 PM",
            ),
        ] {
            assert_eq!(read(at, now), words);
        }
    }

    #[test]
    fn counts_days_across_a_clock_change() {
        assert_eq!(
            read(
                "2026-10-31T23:30[America/New_York]",
                "2026-11-01T23:00[America/New_York]"
            ),
            "Yesterday, 11:30 PM"
        );
    }
}
