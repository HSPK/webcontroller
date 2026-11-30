use anyhow::Result;

use crate::input::{Adapter, Pointer};

pub fn create(dry_run: bool) -> Result<Box<dyn Adapter>> {
    if dry_run {
        tracing::warn!("DRY RUN: system input injection is disabled");
        return Ok(Box::new(DryRun));
    }
    native::create()
}

struct DryRun;

impl Adapter for DryRun {
    fn key(&mut self, key: u16, down: bool, modifiers: u8) -> Result<()> {
        tracing::debug!(key, down, modifiers, "dry-run key");
        Ok(())
    }
    fn text(&mut self, text: &str) -> Result<()> {
        tracing::debug!(bytes = text.len(), "dry-run text (content omitted)");
        Ok(())
    }
    fn pointer(&mut self, action: Pointer, modifiers: u8) -> Result<()> {
        tracing::debug!(?action, modifiers, "dry-run pointer");
        Ok(())
    }
}

#[cfg(any(target_os = "macos", test))]
mod cursor {
    use std::time::{Duration, Instant};

    const IDLE: Duration = Duration::from_millis(80);
    const SYNC_INTERVAL: Duration = Duration::from_millis(16);
    const STALL: Duration = Duration::from_millis(60);
    const WAYPOINT_CAPACITY: usize = 8;

    #[derive(Clone, Copy, Debug, PartialEq)]
    #[repr(C)]
    pub(super) struct Point {
        pub(super) x: f64,
        pub(super) y: f64,
    }

    impl Point {
        fn distance_squared(self, other: Self) -> f64 {
            (self.x - other.x).powi(2) + (self.y - other.y).powi(2)
        }

        fn near_segment(self, start: Self, end: Self) -> bool {
            let dx = end.x - start.x;
            let dy = end.y - start.y;
            let length_squared = dx * dx + dy * dy;
            let fraction = if length_squared == 0.0 {
                0.0
            } else {
                (((self.x - start.x) * dx + (self.y - start.y) * dy) / length_squared)
                    .clamp(0.0, 1.0)
            };
            self.distance_squared(Self {
                x: start.x + fraction * dx,
                y: start.y + fraction * dy,
            }) <= 4.0
        }
    }

    #[derive(Clone, Copy)]
    pub(super) struct LastMove {
        observed: Point,
        posted: Point,
        waypoints: [Point; WAYPOINT_CAPACITY],
        waypoint_count: usize,
        at: Instant,
        synced: Instant,
        stalled_since: Option<Instant>,
    }

    impl LastMove {
        pub(super) fn new(observed: Point, now: Instant) -> Self {
            Self {
                observed,
                posted: observed,
                waypoints: [observed; WAYPOINT_CAPACITY],
                waypoint_count: 0,
                at: now,
                synced: now,
                stalled_since: None,
            }
        }

        pub(super) fn sync_due(self, now: Instant) -> bool {
            now.duration_since(self.synced) >= SYNC_INTERVAL
        }

        pub(super) fn reconcile(mut self, observed: Point, now: Instant) -> Self {
            if now.duration_since(self.at) >= IDLE {
                return Self::new(observed, now);
            }

            let ends = if self.waypoint_count == 0 {
                std::slice::from_ref(&self.posted)
            } else {
                &self.waypoints[..self.waypoint_count]
            };
            // A reversal can overlap an earlier leg; keep pending waypoints on ambiguous reads.
            let Some(segment) = std::iter::once(self.observed)
                .chain(ends.iter().copied())
                .zip(ends.iter().copied())
                .position(|(start, end)| observed.near_segment(start, end))
            else {
                return Self::new(observed, now);
            };
            let trim = segment + usize::from(self.waypoint_count > 0 && ends[segment] == observed);

            let remaining = observed.distance_squared(self.posted);
            let previous = self.observed.distance_squared(self.posted);
            if remaining > 64.0 && previous.sqrt() - remaining.sqrt() <= 0.5 {
                let stalled_since = self.stalled_since.get_or_insert(self.synced);
                if now.duration_since(*stalled_since) >= STALL {
                    return Self::new(observed, now);
                }
            } else {
                self.stalled_since = None;
            }
            if trim != 0 {
                self.waypoints.copy_within(trim..self.waypoint_count, 0);
                self.waypoint_count -= trim;
            }
            self.observed = observed;
            self.synced = now;
            self
        }

        pub(super) fn advance(&mut self, x: i16, y: i16, now: Instant) -> Point {
            self.posted.x += f64::from(x);
            self.posted.y += f64::from(y);
            if self.waypoint_count == WAYPOINT_CAPACITY {
                self.waypoints.copy_within(1.., 0);
                self.waypoint_count -= 1;
            }
            self.waypoints[self.waypoint_count] = self.posted;
            self.waypoint_count += 1;
            self.at = now;
            self.posted
        }
    }

    #[cfg(test)]
    mod tests {
        use super::*;

        fn point(x: f64, y: f64) -> Point {
            Point { x, y }
        }

        #[test]
        fn rapid_moves_skip_reads_and_keep_prediction_during_partial_catch_up() {
            let now = Instant::now();
            let mut prediction = LastMove::new(point(0.0, 0.0), now);
            prediction.advance(20, 10, now);
            let quick = now + Duration::from_millis(8);
            assert!(!prediction.sync_due(quick));
            prediction.advance(20, 10, quick);
            let sync = now + SYNC_INTERVAL;
            assert!(prediction.sync_due(sync));
            let mut prediction = prediction.reconcile(point(20.0, 10.0), sync);
            assert_eq!(prediction.advance(10, 5, sync), point(50.0, 25.0));
        }

        #[test]
        fn partial_catch_up_around_a_corner_keeps_the_prediction() {
            let now = Instant::now();
            let mut prediction = LastMove::new(point(0.0, 0.0), now);
            prediction.advance(20, 0, now);
            prediction.advance(0, 20, now + Duration::from_millis(4));

            let sync = now + SYNC_INTERVAL;
            let mut prediction = prediction.reconcile(point(20.0, 0.0), sync);
            assert_eq!(prediction.advance(0, 5, sync), point(20.0, 25.0));
        }

        #[test]
        fn delayed_catch_up_does_not_undo_an_aiming_reversal() {
            let now = Instant::now();
            let mut prediction = LastMove::new(point(0.0, 0.0), now);
            prediction.advance(15, 0, now);
            prediction.advance(-15, 0, now + Duration::from_millis(4));

            let sync = now + SYNC_INTERVAL;
            let prediction = prediction.reconcile(point(0.0, 0.0), sync);
            let caught_up = sync + SYNC_INTERVAL;
            let mut prediction = prediction.reconcile(point(15.0, 0.0), caught_up);
            assert_eq!(prediction.advance(1, 0, caught_up), point(1.0, 0.0));
        }

        #[test]
        fn physical_mouse_jump_on_the_chord_but_off_the_path_resyncs() {
            let now = Instant::now();
            let mut prediction = LastMove::new(point(0.0, 0.0), now);
            prediction.advance(20, 0, now);
            prediction.advance(0, 20, now + Duration::from_millis(4));

            let sync = now + SYNC_INTERVAL;
            let mut prediction = prediction.reconcile(point(10.0, 10.0), sync);
            assert_eq!(prediction.advance(1, 0, sync), point(11.0, 10.0));
        }

        #[test]
        fn catch_up_discards_waypoints_behind_the_observation() {
            let now = Instant::now();
            let mut prediction = LastMove::new(point(0.0, 0.0), now);
            prediction.advance(20, 0, now);
            prediction.advance(0, 20, now);

            let sync = now + SYNC_INTERVAL;
            let prediction = prediction.reconcile(point(20.0, 12.0), sync);
            assert_eq!(prediction.posted, point(20.0, 20.0));

            let jump = sync + SYNC_INTERVAL;
            let mut prediction = prediction.reconcile(point(20.0, 0.0), jump);
            assert_eq!(prediction.advance(1, 0, jump), point(21.0, 0.0));
        }

        #[test]
        fn overflowing_the_waypoint_history_drops_the_oldest_turn() {
            let now = Instant::now();
            let mut prediction = LastMove::new(point(0.0, 0.0), now);
            prediction.advance(0, 20, now);
            for _ in 0..8 {
                prediction.advance(20, 0, now);
            }

            let sync = now + SYNC_INTERVAL;
            let mut recent = prediction.reconcile(point(20.0, 20.0), sync);
            assert_eq!(recent.advance(1, 0, sync), point(161.0, 20.0));

            let mut dropped = prediction.reconcile(point(0.0, 20.0), sync);
            assert_eq!(dropped.advance(1, 0, sync), point(1.0, 20.0));
        }

        #[test]
        fn physical_mouse_motion_outside_the_trajectory_resyncs() {
            let now = Instant::now();
            let mut prediction = LastMove::new(point(0.0, 0.0), now);
            prediction.advance(30, 0, now);
            let sync = now + SYNC_INTERVAL;
            for observed in [point(0.0, 8.0), point(-8.0, 0.0)] {
                let mut actual = prediction.reconcile(observed, sync);
                assert_eq!(
                    actual.advance(1, 0, sync),
                    point(observed.x + 1.0, observed.y)
                );
            }
        }

        #[test]
        fn idle_resyncs_even_if_observation_is_on_the_trajectory() {
            let now = Instant::now();
            let mut prediction = LastMove::new(point(0.0, 0.0), now);
            prediction.advance(30, 0, now);
            let resume = now + IDLE;
            let mut prediction = prediction.reconcile(point(12.0, 0.0), resume);
            assert_eq!(prediction.advance(1, 0, resume), point(13.0, 0.0));
        }

        #[test]
        fn repeated_screen_edge_clamps_cannot_drift() {
            let now = Instant::now();
            let edge = point(100.0, 0.0);
            let mut prediction = LastMove::new(edge, now);
            prediction.advance(10, 0, now);
            for sample in 1..=12 {
                let sync = now + SYNC_INTERVAL * sample;
                prediction = prediction.reconcile(edge, sync);
                let posted = prediction.advance(10, 0, sync);
                if sample % 4 == 0 {
                    assert_eq!(posted, point(110.0, 0.0));
                } else {
                    assert!(posted.x <= 140.0);
                }
            }
        }
    }
}

#[cfg(target_os = "macos")]
mod native {
    use std::{
        ffi::c_void,
        ptr,
        time::{Duration, Instant},
    };

    use anyhow::{Result, bail, ensure};

    use super::cursor::{LastMove, Point};
    use crate::input::{Adapter, Pointer};

    type Event = *mut c_void;

    #[link(name = "ApplicationServices", kind = "framework")]
    unsafe extern "C" {
        fn AXIsProcessTrusted() -> bool;
    }

    #[link(name = "CoreGraphics", kind = "framework")]
    unsafe extern "C" {
        fn CGEventCreateKeyboardEvent(source: Event, key: u16, down: bool) -> Event;
        fn CGEventCreate(source: Event) -> Event;
        fn CGEventGetLocation(event: Event) -> Point;
        fn CGEventSourceFlagsState(state: i32) -> u64;
        fn CGEventCreateMouseEvent(source: Event, kind: u32, position: Point, button: u32)
        -> Event;
        // wheel1 is a fixed argument; treating it as variadic breaks the Apple Silicon ABI.
        fn CGEventCreateScrollWheelEvent(
            source: Event,
            units: u32,
            wheels: u32,
            wheel1: i32,
            ...
        ) -> Event;
        #[cfg(test)]
        fn CGEventGetIntegerValueField(event: Event, field: u32) -> i64;
        fn CGEventSetIntegerValueField(event: Event, field: u32, value: i64);
        fn CGEventSetFlags(event: Event, flags: u64);
        fn CGEventKeyboardSetUnicodeString(event: Event, length: usize, text: *const u16);
        fn CGEventPost(tap: u32, event: Event);
    }

    #[link(name = "CoreFoundation", kind = "framework")]
    unsafe extern "C" {
        fn CFRelease(value: *const c_void);
        fn CFRetain(value: *const c_void) -> *const c_void;
    }

    #[link(name = "AppKit", kind = "framework")]
    unsafe extern "C" {}

    #[link(name = "objc")]
    unsafe extern "C" {
        fn objc_getClass(name: *const std::ffi::c_char) -> Event;
        fn sel_registerName(name: *const std::ffi::c_char) -> Event;
        fn objc_msgSend();
        fn objc_autoreleasePoolPush() -> Event;
        fn objc_autoreleasePoolPop(pool: Event);
    }

    struct AutoreleasePool(Event);

    impl AutoreleasePool {
        fn new() -> Self {
            Self(unsafe { objc_autoreleasePoolPush() })
        }
    }

    impl Drop for AutoreleasePool {
        fn drop(&mut self) {
            unsafe { objc_autoreleasePoolPop(self.0) };
        }
    }

    fn volume_event(key: u16, down: bool) -> Result<Event> {
        let _pool = AutoreleasePool::new();
        let code = match key {
            0x80 => 0_isize,
            0x81 => 1_isize,
            _ => bail!("unsupported volume key: {key}"),
        };
        let state = if down { 0x0a } else { 0x0b };
        // Volume uses NX_SYSDEFINED / NX_SUBTYPE_AUX_CONTROL_BUTTONS, not virtual keyboard keys.
        // objc_msgSend must use the exact NSEvent factory ABI, including NSPoint by value.
        let create: unsafe extern "C" fn(
            Event,
            Event,
            usize,
            Point,
            usize,
            f64,
            isize,
            Event,
            i16,
            isize,
            isize,
        ) -> Event = unsafe { std::mem::transmute(objc_msgSend as unsafe extern "C" fn()) };
        let get: unsafe extern "C" fn(Event, Event) -> Event =
            unsafe { std::mem::transmute(objc_msgSend as unsafe extern "C" fn()) };
        unsafe {
            let event = create(
                objc_getClass(c"NSEvent".as_ptr()),
                sel_registerName(c"otherEventWithType:location:modifierFlags:timestamp:windowNumber:context:subtype:data1:data2:".as_ptr()),
                14, Point { x: 0.0, y: 0.0 }, (state << 8) as usize, 0.0, 0,
                ptr::null_mut(), 8, (code << 16) | (state << 8), -1,
            );
            ensure!(!event.is_null(), "cannot create system volume event");
            let cg_event = get(event, sel_registerName(c"CGEvent".as_ptr()));
            ensure!(!cg_event.is_null(), "cannot convert system volume event");
            CFRetain(cg_event);
            Ok(cg_event)
        }
    }

    #[link(name = "System")]
    unsafe extern "C" {
        fn pthread_set_qos_class_self_np(class: u32, priority: i32) -> i32;
        #[cfg(test)]
        fn pthread_self() -> *mut c_void;
        #[cfg(test)]
        fn pthread_get_qos_class_np(
            thread: *mut c_void,
            class: *mut u32,
            priority: *mut i32,
        ) -> i32;
    }

    fn request_interactive_qos() -> Result<()> {
        let status = unsafe { pthread_set_qos_class_self_np(0x21, 0) };
        ensure!(
            status == 0,
            "cannot request interactive input QoS: {}",
            std::io::Error::from_raw_os_error(status)
        );
        Ok(())
    }

    pub fn create() -> Result<Box<dyn Adapter>> {
        // The user-session process, not a system service, must have TCC permission.
        ensure!(
            unsafe { AXIsProcessTrusted() },
            "macOS Accessibility permission is required. Enable this executable/terminal in System Settings > Privacy & Security > Accessibility, then restart. Use --dry-run to preview without injection."
        );
        if let Err(error) = request_interactive_qos() {
            tracing::warn!(%error, "native input will use the existing thread QoS");
        }
        Ok(Box::new(Mac {
            caps_lock: unsafe { CGEventSourceFlagsState(1) } & (1 << 16) != 0,
            last_move: None,
        }))
    }

    struct Mac {
        caps_lock: bool,
        last_move: Option<LastMove>,
    }

    fn location() -> Result<Point> {
        let event = unsafe { CGEventCreate(ptr::null_mut()) };
        ensure!(!event.is_null(), "cannot read current pointer position");
        let point = unsafe { CGEventGetLocation(event) };
        unsafe {
            CFRelease(event);
        }
        Ok(point)
    }

    fn post(event: Event, modifiers: u8, caps_lock: bool) -> Result<()> {
        ensure!(!event.is_null(), "cannot create pointer event");
        unsafe {
            CGEventSetFlags(
                event,
                flags(modifiers) | if caps_lock { 1 << 16 } else { 0 },
            );
            CGEventPost(0, event);
            CFRelease(event);
        }
        Ok(())
    }

    fn flags(modifiers: u8) -> u64 {
        let mut flags = 0;
        for (mask, flag) in [
            (0x11, 1 << 18),
            (0x22, 1 << 17),
            (0x44, 1 << 19),
            (0x88, 1 << 20),
        ] {
            if modifiers & mask != 0 {
                flags |= flag;
            }
        }
        flags
    }

    impl Adapter for Mac {
        fn key(&mut self, key: u16, down: bool, modifiers: u8) -> Result<()> {
            if matches!(key, 0x80..=0x81) {
                if down {
                    // The executor owns hold/repeat timing; each step is a complete media-key press.
                    for pressed in [true, false] {
                        let event = volume_event(key, pressed)?;
                        unsafe {
                            CGEventPost(0, event);
                            CFRelease(event);
                        }
                    }
                }
                return Ok(());
            }
            let code = match key {
                0x04..=0x1d => [
                    0, 11, 8, 2, 14, 3, 5, 4, 34, 38, 40, 37, 46, 45, 31, 35, 12, 15, 1, 17, 32, 9,
                    13, 7, 16, 6,
                ][usize::from(key - 0x04)],
                0x1e..=0x27 => [18, 19, 20, 21, 23, 22, 26, 28, 25, 29][usize::from(key - 0x1e)],
                0x28..=0x38 => [
                    36, 53, 51, 48, 49, 27, 24, 33, 30, 42, 42, 41, 39, 50, 43, 47, 44,
                ][usize::from(key - 0x28)],
                0x39 => 57,
                0x3a..=0x45 => [122, 120, 99, 118, 96, 97, 98, 100, 101, 109, 103, 111]
                    [usize::from(key - 0x3a)],
                0x49..=0x52 => {
                    [114, 115, 116, 117, 119, 121, 124, 123, 125, 126][usize::from(key - 0x49)]
                }
                0x53..=0x63 => [
                    71, 75, 67, 78, 69, 76, 83, 84, 85, 86, 87, 88, 89, 91, 92, 82, 65,
                ][usize::from(key - 0x53)],
                0x65 => 110,
                0xe0..=0xe7 => [59, 56, 58, 55, 62, 60, 61, 54][usize::from(key - 0xe0)],
                _ => bail!("unsupported macOS key: {key}"),
            };
            let event = unsafe { CGEventCreateKeyboardEvent(ptr::null_mut(), code, down) };
            ensure!(!event.is_null(), "CGEventCreateKeyboardEvent failed");
            if key == 0x39 && down {
                self.caps_lock = !self.caps_lock;
            }
            unsafe {
                CGEventSetFlags(
                    event,
                    flags(modifiers) | if self.caps_lock { 1 << 16 } else { 0 },
                );
                CGEventPost(0, event);
                CFRelease(event);
            }
            Ok(())
        }

        fn text(&mut self, text: &str) -> Result<()> {
            let deadline = Instant::now() + Duration::from_millis(400);
            for character in text.chars() {
                ensure!(
                    Instant::now() < deadline,
                    "text execution budget exceeded; text may be partial, do not automatically retry"
                );
                let mut buffer = [0; 2];
                let units = character.encode_utf16(&mut buffer);
                for down in [true, false] {
                    let event = unsafe { CGEventCreateKeyboardEvent(ptr::null_mut(), 0, down) };
                    ensure!(
                        !event.is_null(),
                        "Unicode event creation failed; text may be partial"
                    );
                    unsafe {
                        CGEventSetFlags(event, 0);
                        CGEventKeyboardSetUnicodeString(event, units.len(), units.as_ptr());
                        CGEventPost(0, event);
                        CFRelease(event);
                    }
                }
            }
            Ok(())
        }

        fn pointer(&mut self, action: Pointer, modifiers: u8) -> Result<()> {
            let event = match action {
                Pointer::Move { x, y, buttons } => {
                    let now = Instant::now();
                    let mut prediction = match self.last_move {
                        Some(last) if last.sync_due(now) => last.reconcile(location()?, now),
                        Some(last) => last,
                        None => LastMove::new(location()?, now),
                    };
                    let point = prediction.advance(x, y, now);
                    let (kind, button) = if buttons & 1 != 0 {
                        (6, 0)
                    } else if buttons & 2 != 0 {
                        (7, 1)
                    } else if buttons & 4 != 0 {
                        (27, 2)
                    } else {
                        (5, 0)
                    };
                    let event =
                        unsafe { CGEventCreateMouseEvent(ptr::null_mut(), kind, point, button) };
                    ensure!(!event.is_null(), "cannot create pointer movement");
                    self.last_move = Some(prediction);
                    unsafe {
                        CGEventSetIntegerValueField(event, 4, i64::from(x));
                        CGEventSetIntegerValueField(event, 5, i64::from(y));
                    }
                    event
                }
                Pointer::Button {
                    button,
                    down,
                    count,
                } => {
                    self.last_move = None;
                    let kind = match (button, down) {
                        (1, true) => 1,
                        (1, false) => 2,
                        (2, true) => 3,
                        (2, false) => 4,
                        (3, true) => 25,
                        (3, false) => 26,
                        _ => bail!("unsupported mouse button"),
                    };
                    let event = unsafe {
                        CGEventCreateMouseEvent(
                            ptr::null_mut(),
                            kind,
                            location()?,
                            u32::from(button - 1),
                        )
                    };
                    ensure!(!event.is_null(), "cannot create mouse button event");
                    unsafe {
                        CGEventSetIntegerValueField(event, 1, i64::from(count));
                    }
                    event
                }
                Pointer::Scroll { x, y } => {
                    self.last_move = None;
                    let event = unsafe {
                        CGEventCreateScrollWheelEvent(
                            ptr::null_mut(),
                            0,
                            2,
                            -i32::from(y),
                            -i32::from(x),
                        )
                    };
                    ensure!(!event.is_null(), "cannot create scroll event");
                    unsafe {
                        CGEventSetIntegerValueField(event, 88, 1);
                        CGEventSetIntegerValueField(event, 96, -i64::from(y));
                        CGEventSetIntegerValueField(event, 97, -i64::from(x));
                    }
                    event
                }
            };
            post(event, modifiers, self.caps_lock)
        }
    }

    #[cfg(test)]
    mod tests {
        use super::*;

        #[test]
        fn volume_events_encode_system_media_keys_without_posting_input() {
            let _pool = AutoreleasePool::new();
            let from_cg: unsafe extern "C" fn(Event, Event, Event) -> Event =
                unsafe { std::mem::transmute(objc_msgSend as unsafe extern "C" fn()) };
            let integer: unsafe extern "C" fn(Event, Event) -> isize =
                unsafe { std::mem::transmute(objc_msgSend as unsafe extern "C" fn()) };
            for (key, code) in [(0x80, 0), (0x81, 1)] {
                for down in [true, false] {
                    let cg_event = volume_event(key, down).unwrap();
                    unsafe {
                        let event = from_cg(
                            objc_getClass(c"NSEvent".as_ptr()),
                            sel_registerName(c"eventWithCGEvent:".as_ptr()),
                            cg_event,
                        );
                        assert!(!event.is_null());
                        assert_eq!(integer(event, sel_registerName(c"type".as_ptr())), 14);
                        assert_eq!(integer(event, sel_registerName(c"subtype".as_ptr())), 8);
                        assert_eq!(
                            integer(event, sel_registerName(c"data1".as_ptr())),
                            (code << 16) | (if down { 0x0a } else { 0x0b } << 8),
                        );
                        CFRelease(cg_event);
                    }
                }
            }
        }

        #[test]
        fn native_input_thread_can_request_interactive_qos() {
            std::thread::spawn(|| {
                request_interactive_qos().unwrap();
                let mut class = 0;
                let mut priority = 0;
                assert_eq!(
                    unsafe { pthread_get_qos_class_np(pthread_self(), &mut class, &mut priority) },
                    0
                );
                assert_eq!(class, 0x21);
                assert_eq!(priority, 0);
            })
            .join()
            .unwrap();
        }

        #[test]
        fn scroll_events_preserve_both_pixel_axes() {
            for (x, y) in [(0_i16, 40_i16), (0, -40), (12, -24), (-12, 24)] {
                let event = unsafe {
                    CGEventCreateScrollWheelEvent(
                        ptr::null_mut(),
                        0,
                        2,
                        -i32::from(y),
                        -i32::from(x),
                    )
                };
                assert!(!event.is_null());
                let (vertical, horizontal, continuous) = unsafe {
                    let values = (
                        CGEventGetIntegerValueField(event, 96),
                        CGEventGetIntegerValueField(event, 97),
                        CGEventGetIntegerValueField(event, 88),
                    );
                    CFRelease(event);
                    values
                };
                assert_eq!(vertical, -i64::from(y), "native vertical pixel delta");
                assert_eq!(horizontal, -i64::from(x), "native horizontal pixel delta");
                assert_eq!(continuous, 1, "scrolling must use pixel units");
            }
        }
    }
}

#[cfg(target_os = "windows")]
mod native {
    use anyhow::{Result, bail, ensure};
    use std::time::{Duration, Instant};
    use windows_sys::Win32::UI::Input::KeyboardAndMouse::{
        INPUT, INPUT_0, INPUT_KEYBOARD, INPUT_MOUSE, KEYBDINPUT, KEYEVENTF_EXTENDEDKEY,
        KEYEVENTF_KEYUP, KEYEVENTF_SCANCODE, KEYEVENTF_UNICODE, MOUSEEVENTF_HWHEEL,
        MOUSEEVENTF_LEFTDOWN, MOUSEEVENTF_LEFTUP, MOUSEEVENTF_MIDDLEDOWN, MOUSEEVENTF_MIDDLEUP,
        MOUSEEVENTF_MOVE, MOUSEEVENTF_RIGHTDOWN, MOUSEEVENTF_RIGHTUP, MOUSEEVENTF_WHEEL,
        MOUSEINPUT, SendInput,
    };

    use crate::input::{Adapter, Pointer};

    pub fn create() -> Result<Box<dyn Adapter>> {
        Ok(Box::new(Windows))
    }

    struct Windows;

    fn send(scan: u16, flags: u32) -> Result<()> {
        let input = INPUT {
            r#type: INPUT_KEYBOARD,
            Anonymous: INPUT_0 {
                ki: KEYBDINPUT {
                    wVk: 0,
                    wScan: scan,
                    dwFlags: flags,
                    time: 0,
                    dwExtraInfo: 0,
                },
            },
        };
        inject(input)
    }

    fn inject(input: INPUT) -> Result<()> {
        ensure!(
            unsafe { SendInput(1, &input, std::mem::size_of::<INPUT>() as i32) } == 1,
            "SendInput failed (possibly UIPI / desktop restrictions): {}",
            std::io::Error::last_os_error()
        );
        Ok(())
    }

    impl Adapter for Windows {
        fn key(&mut self, key: u16, down: bool, _modifiers: u8) -> Result<()> {
            if matches!(key, 0x80..=0x81) {
                return inject(INPUT {
                    r#type: INPUT_KEYBOARD,
                    Anonymous: INPUT_0 {
                        ki: KEYBDINPUT {
                            wVk: if key == 0x80 { 0xaf } else { 0xae },
                            wScan: 0,
                            dwFlags: if down { 0 } else { KEYEVENTF_KEYUP },
                            time: 0,
                            dwExtraInfo: 0,
                        },
                    },
                });
            }
            let (scan, extended) = match key {
                0x04..=0x1d => (
                    [
                        0x1e, 0x30, 0x2e, 0x20, 0x12, 0x21, 0x22, 0x23, 0x17, 0x24, 0x25, 0x26,
                        0x32, 0x31, 0x18, 0x19, 0x10, 0x13, 0x1f, 0x14, 0x16, 0x2f, 0x11, 0x2d,
                        0x15, 0x2c,
                    ][usize::from(key - 0x04)],
                    false,
                ),
                0x1e..=0x27 => (key - 0x1e + 2, false),
                0x28..=0x38 => (
                    [
                        0x1c, 0x01, 0x0e, 0x0f, 0x39, 0x0c, 0x0d, 0x1a, 0x1b, 0x2b, 0x2b, 0x27,
                        0x28, 0x29, 0x33, 0x34, 0x35,
                    ][usize::from(key - 0x28)],
                    false,
                ),
                0x39 => (0x3a, false),
                0x3a..=0x43 => (key - 0x3a + 0x3b, false),
                0x44 => (0x57, false),
                0x45 => (0x58, false),
                0x49..=0x52 => (
                    [0x52, 0x47, 0x49, 0x53, 0x4f, 0x51, 0x4d, 0x4b, 0x50, 0x48]
                        [usize::from(key - 0x49)],
                    true,
                ),
                0x53..=0x63 => (
                    [
                        0x45, 0x35, 0x37, 0x4a, 0x4e, 0x1c, 0x4f, 0x50, 0x51, 0x4b, 0x4c, 0x4d,
                        0x47, 0x48, 0x49, 0x52, 0x53,
                    ][usize::from(key - 0x53)],
                    matches!(key, 0x53 | 0x54 | 0x58),
                ),
                0x65 => (0x5d, true),
                0xe0..=0xe7 => (
                    [0x1d, 0x2a, 0x38, 0x5b, 0x1d, 0x36, 0x38, 0x5c][usize::from(key - 0xe0)],
                    matches!(key, 0xe3 | 0xe4 | 0xe6 | 0xe7),
                ),
                _ => bail!("unsupported Windows key: {key}"),
            };
            send(
                scan,
                KEYEVENTF_SCANCODE
                    | if extended { KEYEVENTF_EXTENDEDKEY } else { 0 }
                    | if down { 0 } else { KEYEVENTF_KEYUP },
            )
        }

        fn text(&mut self, text: &str) -> Result<()> {
            let deadline = Instant::now() + Duration::from_millis(400);
            for unit in text.encode_utf16() {
                ensure!(
                    Instant::now() < deadline,
                    "text execution budget exceeded; text may be partial, do not automatically retry"
                );
                send(unit, KEYEVENTF_UNICODE)?;
                send(unit, KEYEVENTF_UNICODE | KEYEVENTF_KEYUP)?;
            }
            Ok(())
        }

        fn pointer(&mut self, action: Pointer, _modifiers: u8) -> Result<()> {
            let mouse = |dx, dy, data, flags| {
                inject(INPUT {
                    r#type: INPUT_MOUSE,
                    Anonymous: INPUT_0 {
                        mi: MOUSEINPUT {
                            dx,
                            dy,
                            mouseData: data,
                            dwFlags: flags,
                            time: 0,
                            dwExtraInfo: 0,
                        },
                    },
                })
            };
            match action {
                Pointer::Move { x, y, .. } => {
                    mouse(i32::from(x), i32::from(y), 0, MOUSEEVENTF_MOVE)
                }
                Pointer::Button { button, down, .. } => {
                    let flag = match (button, down) {
                        (1, true) => MOUSEEVENTF_LEFTDOWN,
                        (1, false) => MOUSEEVENTF_LEFTUP,
                        (2, true) => MOUSEEVENTF_RIGHTDOWN,
                        (2, false) => MOUSEEVENTF_RIGHTUP,
                        (3, true) => MOUSEEVENTF_MIDDLEDOWN,
                        (3, false) => MOUSEEVENTF_MIDDLEUP,
                        _ => bail!("unsupported mouse button"),
                    };
                    mouse(0, 0, 0, flag)
                }
                Pointer::Scroll { x, y } => {
                    if y != 0 {
                        mouse(0, 0, (-i32::from(y) * 3) as u32, MOUSEEVENTF_WHEEL)?;
                    }
                    if x != 0 {
                        mouse(0, 0, (i32::from(x) * 3) as u32, MOUSEEVENTF_HWHEEL)?;
                    }
                    Ok(())
                }
            }
        }
    }
}

#[cfg(not(any(target_os = "macos", target_os = "windows")))]
mod native {
    use crate::input::Adapter;
    use anyhow::{Result, bail};

    pub fn create() -> Result<Box<dyn Adapter>> {
        bail!("native injection supports macOS and Windows only; use --dry-run")
    }
}
