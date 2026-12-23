//! Times in words, on this computer's clock. Same wording as the web app's `describeTime` in English.
use std::ffi::c_int;
use std::time::{SystemTime, UNIX_EPOCH};

/// The fields every C library's `struct tm` starts with, and room for what some add after them.
#[repr(C)]
#[derive(Clone, Copy, Debug, Default, PartialEq)]
struct Moment {
    second: c_int,
    minute: c_int,
    hour: c_int,
    day: c_int,
    /// From 0.
    month: c_int,
    /// Since 1900.
    year: c_int,
    /// From Sunday.
    weekday: c_int,
    day_of_year: c_int,
    summer: c_int,
    rest: [u64; 4],
}

unsafe extern "C" {
    #[cfg(unix)]
    fn localtime_r(seconds: *const i64, out: *mut Moment) -> *mut Moment;
    #[cfg(windows)]
    fn _localtime64_s(out: *mut Moment, seconds: *const i64) -> c_int;
}

/// Rust's own library has no local time, and the C library it links on every system does.
fn local(at_ms: i64) -> Moment {
    let seconds = at_ms.div_euclid(1000);
    let mut moment = Moment::default();
    // SAFETY: both pointers are valid for the call, time_t is 64 bits on every system this app is
    // built for, and `Moment` is at least as large as the C library's `struct tm`.
    unsafe {
        #[cfg(unix)]
        localtime_r(&seconds, &mut moment);
        #[cfg(windows)]
        _localtime64_s(&mut moment, &seconds);
    }
    moment
}

pub fn describe_time(at_ms: i64) -> String {
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |now| now.as_millis() as i64);
    describe(local(at_ms), local(now))
}

const WEEKDAYS: [&str; 7] = [
    "Sunday",
    "Monday",
    "Tuesday",
    "Wednesday",
    "Thursday",
    "Friday",
    "Saturday",
];
const MONTHS: [&str; 12] = [
    "January",
    "February",
    "March",
    "April",
    "May",
    "June",
    "July",
    "August",
    "September",
    "October",
    "November",
    "December",
];

fn describe(at: Moment, now: Moment) -> String {
    let half = if at.hour < 12 { "AM" } else { "PM" };
    let hour = (at.hour + 11) % 12 + 1;
    let time = format!("{hour}:{:02} {half}", at.minute);
    let name = |names: &[&'static str], index: c_int| {
        names.get(index as usize).copied().unwrap_or_default()
    };
    match day_number(now) - day_number(at) {
        ..=0 => time,
        1 => format!("Yesterday, {time}"),
        2..=6 => format!("{}, {time}", name(&WEEKDAYS, at.weekday)),
        _ => {
            let year = if at.year == now.year {
                String::new()
            } else {
                format!(", {}", at.year + 1900)
            };
            format!("{} {}{year}, {time}", name(&MONTHS, at.month), at.day)
        }
    }
}

fn day_number(moment: Moment) -> i64 {
    let years = i64::from(moment.year);
    // Leap days since 1900, which wasn't a leap year; right until 2100.
    years * 365 + (years - 1).div_euclid(4) + i64::from(moment.day_of_year)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn on(year: c_int, month: c_int, day: c_int, day_of_year: c_int, weekday: c_int) -> Moment {
        Moment {
            minute: 5,
            hour: 22,
            day,
            month,
            year: year - 1900,
            weekday,
            day_of_year,
            ..Default::default()
        }
    }

    #[test]
    fn says_when_like_the_web_app() {
        let now = on(2026, 0, 1, 0, 4);
        assert_eq!(describe(now, now), "10:05 PM");
        assert_eq!(
            describe(on(2025, 11, 31, 364, 3), now),
            "Yesterday, 10:05 PM"
        );
        assert_eq!(
            describe(on(2025, 11, 27, 360, 6), now),
            "Saturday, 10:05 PM"
        );
        assert_eq!(
            describe(on(2025, 11, 3, 336, 3), now),
            "December 3, 2025, 10:05 PM"
        );
        let midnight = Moment {
            hour: 0,
            ..on(2026, 2, 4, 62, 3)
        };
        assert_eq!(
            describe(midnight, on(2026, 5, 4, 154, 4)),
            "March 4, 12:05 AM"
        );
        assert_eq!(
            describe(on(2024, 11, 31, 365, 2), on(2025, 0, 1, 0, 3)),
            "Yesterday, 10:05 PM"
        );
    }

    #[test]
    fn reads_this_computers_clock() {
        // Noon UTC on 15 June 2026 is the 15th or 16th everywhere.
        let moment = local(1_781_524_800_000);
        assert_eq!((moment.year, moment.month), (126, 5));
        assert!((15..=16).contains(&moment.day));
    }
}
