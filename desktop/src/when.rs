//! When something was said, in words.
use jiff::{Timestamp, Zoned, civil, tz::TimeZone};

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

/// The day a photo was taken: "Thursday, October 8", with the year when it isn't this one.
pub fn day_taken(taken: &str) -> Option<String> {
    day_in(taken, Zoned::now().year())
}

fn day_in(taken: &str, this_year: i16) -> Option<String> {
    let day: civil::Date = taken.get(..10)?.parse().ok()?;
    let words = day.strftime("%A, %B %-d").to_string();
    Some(match day.year() == this_year {
        true => words,
        false => format!("{words}, {}", day.year()),
    })
}

pub fn time_taken(taken: &str) -> Option<String> {
    let time: civil::Time = taken.get(11..)?.parse().ok()?;
    Some(time.strftime("%-I:%M %p").to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_photo_says_its_own_day_and_time() {
        let taken = "2025-10-08T15:02";
        assert_eq!(day_in(taken, 2025).as_deref(), Some("Wednesday, October 8"));
        assert_eq!(
            day_in(taken, 2026).as_deref(),
            Some("Wednesday, October 8, 2025")
        );
        assert_eq!(time_taken(taken).as_deref(), Some("3:02 PM"));
        assert_eq!(time_taken("2025-10-08"), None);
        assert_eq!(day_in("soon", 2026), None);
    }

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
