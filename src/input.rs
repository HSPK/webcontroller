use std::{
    collections::BTreeSet,
    sync::{
        Arc, Mutex,
        mpsc::{self, SyncSender},
    },
    time::{Duration, Instant},
};

use anyhow::{Context, Result, anyhow, bail, ensure};
use tokio::sync::oneshot;

use crate::{platform, protocol::Command};

pub const LEASE: Duration = Duration::from_millis(1200);
pub(crate) const INPUT_TIMEOUT: Duration = Duration::from_millis(700);
const REPEAT_DELAY: Duration = Duration::from_millis(450);
const REPEAT_INTERVAL: Duration = Duration::from_millis(45);
const MAX_MOTION_BATCH: usize = 32;

pub trait Adapter {
    fn key(&mut self, key: u16, down: bool, modifiers: u8) -> Result<()>;
    fn text(&mut self, text: &str) -> Result<()>;
    fn pointer(&mut self, action: Pointer, modifiers: u8) -> Result<()>;
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Pointer {
    Move { x: i16, y: i16, buttons: u8 },
    Button { button: u8, down: bool, count: u8 },
    Scroll { x: i16, y: i16 },
}

struct Request {
    command: Command,
    reply: oneshot::Sender<Result<()>>,
    session: Option<Arc<InputSession>>,
}

#[derive(Default)]
enum SessionState {
    #[default]
    Open,
    Leased(Instant),
    Closed,
}

#[derive(Default)]
pub(crate) struct InputSession(Mutex<SessionState>);

impl InputSession {
    pub(crate) fn renew(&self, now: Instant) {
        let mut state = self.0.lock().unwrap();
        if !matches!(*state, SessionState::Closed) {
            *state = SessionState::Leased(now + LEASE);
        }
    }

    pub(crate) fn cancel(&self) {
        *self.0.lock().unwrap() = SessionState::Closed;
    }

    pub(crate) fn is_active(&self, now: Instant) -> bool {
        match *self.0.lock().unwrap() {
            SessionState::Open => true,
            SessionState::Leased(deadline) => now < deadline,
            SessionState::Closed => false,
        }
    }
}

impl Request {
    fn is_live(&self, now: Instant) -> bool {
        match &self.session {
            Some(session) => !self.reply.is_closed() && session.is_active(now),
            None => !self.reply.is_closed() || matches!(self.command, Command::Release),
        }
    }
}

#[derive(Clone)]
pub struct InputHandle {
    sender: SyncSender<Request>,
}

impl InputHandle {
    pub fn start(dry_run: bool) -> Result<Self> {
        let (sender, receiver) = mpsc::sync_channel::<Request>(64);
        let (ready_tx, ready_rx) = mpsc::sync_channel(1);
        std::thread::Builder::new()
            .name("input-executor".into())
            .spawn(move || {
                let adapter = match platform::create(dry_run) {
                    Ok(adapter) => adapter,
                    Err(error) => {
                        let _ = ready_tx.send(Err(error));
                        return;
                    }
                };
                if ready_tx.send(Ok(())).is_err() {
                    return;
                }
                run_executor(Engine::new(adapter), receiver);
            })?;
        ready_rx
            .recv()
            .context("input executor failed to start")??;
        Ok(Self { sender })
    }

    pub fn submit(&self, command: Command) -> Result<oneshot::Receiver<Result<()>>> {
        self.enqueue(command, None)
    }

    pub(crate) fn submit_scoped(
        &self,
        command: Command,
        session: &Arc<InputSession>,
    ) -> Result<oneshot::Receiver<Result<()>>> {
        self.enqueue(command, Some(session.clone()))
    }

    fn enqueue(
        &self,
        command: Command,
        session: Option<Arc<InputSession>>,
    ) -> Result<oneshot::Receiver<Result<()>>> {
        let (reply, result) = oneshot::channel();
        self.sender
            .try_send(Request {
                command,
                reply,
                session,
            })
            .map_err(|error| anyhow!("input executor unavailable: {error}"))?;
        Ok(result)
    }

    pub async fn execute(&self, command: Command) -> Result<()> {
        tokio::time::timeout(INPUT_TIMEOUT, self.submit(command)?)
            .await
            .context("input executor timed out; result is uncertain")?
            .context("input executor stopped")?
    }
}

fn run_executor<A: Adapter>(mut engine: Engine<A>, receiver: mpsc::Receiver<Request>) -> A {
    let mut retry = false;
    let mut peeked = None;
    let mut replies = Vec::with_capacity(MAX_MOTION_BATCH - 1);
    loop {
        let request = if let Some(next) = peeked.take() {
            Ok(next)
        } else if retry {
            receiver.recv_timeout(Duration::from_millis(8))
        } else if let Some(deadline) = engine.next_wake() {
            receiver.recv_timeout(deadline.saturating_duration_since(Instant::now()))
        } else {
            receiver
                .recv()
                .map_err(|_| mpsc::RecvTimeoutError::Disconnected)
        };
        let now = Instant::now();
        let tick = engine.tick(now);
        retry = tick.is_err();
        if let Err(error) = &tick {
            tracing::error!(%error, "input watchdog failed");
        }
        let mut request = match request {
            Ok(request) if request.is_live(now) => request,
            Ok(_) | Err(mpsc::RecvTimeoutError::Timeout) => continue,
            Err(mpsc::RecvTimeoutError::Disconnected) => {
                if let Err(error) = engine.release() {
                    tracing::error!(%error, "input shutdown cleanup failed");
                }
                return engine.adapter;
            }
        };

        if matches!(request.command, Command::Move(..) | Command::Scroll(..)) && tick.is_ok() {
            while replies.len() < MAX_MOTION_BATCH - 1 {
                let Ok(next) = receiver.try_recv() else { break };
                if !next.is_live(Instant::now()) {
                    continue;
                }
                let same_session = match (&request.session, &next.session) {
                    (Some(left), Some(right)) => Arc::ptr_eq(left, right),
                    (None, None) => true,
                    _ => false,
                };
                let sum = match (&mut request.command, &next.command) {
                    (Command::Move(x, y), Command::Move(nx, ny))
                    | (Command::Scroll(x, y), Command::Scroll(nx, ny))
                        if same_session =>
                    {
                        x.checked_add(*nx).zip(y.checked_add(*ny)).map(|(sx, sy)| {
                            *x = sx;
                            *y = sy;
                        })
                    }
                    _ => None,
                };
                if sum.is_none() {
                    peeked = Some(next);
                    break;
                }
                replies.push(next.reply);
            }
        }

        let now = Instant::now();
        let result = tick.and_then(|_| {
            ensure!(
                request
                    .session
                    .as_ref()
                    .is_none_or(|session| session.is_active(now)),
                "input session ended"
            );
            engine.apply(request.command, now)
        });
        if let Err(error) = &result {
            // Cancel before reporting the failure; the executor can reach the next request
            // before the websocket writer has observed this result.
            if let Some(session) = &request.session {
                session.cancel();
            }
            tracing::warn!(%error, "input command failed");
            if !replies.is_empty() {
                let message = error.to_string();
                for reply in replies.drain(..) {
                    let _ = reply.send(Err(anyhow!("{message}")));
                }
            }
        } else {
            for reply in replies.drain(..) {
                let _ = reply.send(Ok(()));
            }
        }
        let _ = request.reply.send(result);
    }
}

struct Engine<A> {
    adapter: A,
    held: BTreeSet<u16>,
    deadline: Option<Instant>,
    repeat: Option<(u16, Instant)>,
    expired: bool,
    buttons: u8,
    last_click: Option<(u8, Instant)>,
}

impl<A: Adapter> Engine<A> {
    fn new(adapter: A) -> Self {
        Self {
            adapter,
            held: BTreeSet::new(),
            deadline: None,
            repeat: None,
            expired: false,
            buttons: 0,
            last_click: None,
        }
    }

    fn modifiers(keys: &BTreeSet<u16>) -> u8 {
        keys.iter()
            .filter(|key| (0xe0..=0xe7).contains(*key))
            .fold(0, |mask, key| mask | (1 << (key - 0xe0)))
    }

    fn next_wake(&self) -> Option<Instant> {
        self.deadline
            .into_iter()
            .chain(self.repeat.map(|(_, due)| due))
            .min()
    }

    fn key(&mut self, key: u16, down: bool, now: Instant) -> Result<()> {
        if self.held.contains(&key) == down {
            return Ok(());
        }
        let mut next = self.held.clone();
        if down {
            next.insert(key);
        } else {
            next.remove(&key);
        }
        self.adapter.key(key, down, Self::modifiers(&next))?;
        self.held = next;
        if down && key < 0xe0 && !matches!(key, 0x39 | 0x53 | 0x65) {
            self.repeat = Some((key, now + REPEAT_DELAY));
        } else if self.repeat.is_some_and(|(repeating, _)| repeating == key) {
            self.repeat = None;
        }
        Ok(())
    }

    fn apply(&mut self, command: Command, now: Instant) -> Result<()> {
        ensure!(
            !self.expired || matches!(command, Command::Release),
            "input lease expired; reconnect without replay"
        );
        match command {
            Command::Down(key) => self.key(key, true, now)?,
            Command::Up(key) => self.key(key, false, now)?,
            Command::Text(text) => {
                ensure!(
                    Self::modifiers(&self.held) == 0 && self.buttons == 0,
                    "release modifier keys and mouse buttons before submitting text"
                );
                self.adapter.text(&text)?;
            }
            Command::Release => {
                self.release()?;
                self.expired = false;
            }
            Command::Heartbeat => {}
            Command::Chord(keys) => {
                ensure!(
                    self.held.is_empty() && self.buttons == 0,
                    "release held keys and mouse buttons before a shortcut"
                );
                for key in keys {
                    if let Err(error) = self.key(key, true, now) {
                        return match self.release() {
                            Ok(()) => Err(error),
                            Err(cleanup) => Err(anyhow!("{error}; cleanup failed: {cleanup}")),
                        };
                    }
                }
                self.release()?;
            }
            Command::Move(x, y) => {
                self.last_click = None;
                self.adapter.pointer(
                    Pointer::Move {
                        x,
                        y,
                        buttons: self.buttons,
                    },
                    Self::modifiers(&self.held),
                )?;
            }
            Command::Scroll(x, y) => {
                self.last_click = None;
                self.adapter
                    .pointer(Pointer::Scroll { x, y }, Self::modifiers(&self.held))?;
            }
            Command::MouseDown(button) => {
                self.last_click = None;
                self.mouse_button(button, true, 1)?;
            }
            Command::MouseUp(button) => self.mouse_button(button, false, 1)?,
            Command::Click(button, count) => {
                ensure!(self.buttons == 0, "release mouse buttons before clicking");
                let double = count == 1
                    && self.last_click.is_some_and(|(previous, time)| {
                        previous == button
                            && now.saturating_duration_since(time) <= Duration::from_millis(350)
                    });
                for click in 1..=count {
                    let native_count = if double { 2 } else { click };
                    self.mouse_button(button, true, native_count)?;
                    self.mouse_button(button, false, native_count)?;
                }
                self.last_click = if count == 1 && !double {
                    Some((button, now))
                } else {
                    None
                };
            }
        }
        self.deadline = Some(now + LEASE);
        Ok(())
    }

    fn release(&mut self) -> Result<()> {
        self.repeat = None;
        self.last_click = None;
        let mut errors = Vec::new();
        for button in 1..=3 {
            if let Err(error) = self.mouse_button(button, false, 1) {
                errors.push(error.to_string());
            }
        }
        // Release ordinary keys before modifiers so shortcuts end predictably.
        let keys: Vec<_> = self.held.iter().copied().collect();
        for key in keys {
            if let Err(error) = self.key(key, false, Instant::now()) {
                errors.push(error.to_string());
            }
        }
        if !errors.is_empty() {
            bail!("failed to release keys: {}", errors.join("; "));
        }
        Ok(())
    }

    fn mouse_button(&mut self, button: u8, down: bool, count: u8) -> Result<()> {
        let bit = 1 << (button - 1);
        if (self.buttons & bit != 0) == down {
            return Ok(());
        }
        self.adapter.pointer(
            Pointer::Button {
                button,
                down,
                count,
            },
            Self::modifiers(&self.held),
        )?;
        if down {
            self.buttons |= bit;
        } else {
            self.buttons &= !bit;
        }
        Ok(())
    }

    fn expire(&mut self, now: Instant) -> Result<()> {
        if self.deadline.is_some_and(|deadline| now >= deadline) {
            self.release()?;
            self.deadline = None;
            self.expired = true;
        }
        Ok(())
    }

    fn tick(&mut self, now: Instant) -> Result<()> {
        self.expire(now)?;
        if let Some((key, due)) = self.repeat
            && now >= due
        {
            self.adapter.key(key, true, Self::modifiers(&self.held))?;
            self.repeat = Some((key, now + REPEAT_INTERVAL));
        }
        Ok(())
    }
}

impl Adapter for Box<dyn Adapter> {
    fn key(&mut self, key: u16, down: bool, modifiers: u8) -> Result<()> {
        (**self).key(key, down, modifiers)
    }
    fn text(&mut self, text: &str) -> Result<()> {
        (**self).text(text)
    }
    fn pointer(&mut self, action: Pointer, modifiers: u8) -> Result<()> {
        (**self).pointer(action, modifiers)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[derive(Default)]
    struct Recording {
        events: Vec<(u16, bool, u8)>,
        text: String,
        pointer: Vec<(Pointer, u8)>,
    }
    impl Adapter for Recording {
        fn key(&mut self, key: u16, down: bool, modifiers: u8) -> Result<()> {
            self.events.push((key, down, modifiers));
            Ok(())
        }
        fn text(&mut self, text: &str) -> Result<()> {
            self.text.push_str(text);
            Ok(())
        }
        fn pointer(&mut self, action: Pointer, modifiers: u8) -> Result<()> {
            self.pointer.push((action, modifiers));
            Ok(())
        }
    }

    fn run_queued(commands: impl IntoIterator<Item = Command>) -> Recording {
        let (sender, receiver) = mpsc::sync_channel(64);
        let input = InputHandle { sender };
        let replies: Vec<_> = commands
            .into_iter()
            .map(|command| input.submit(command).unwrap())
            .collect();
        drop(input);
        let recording = run_executor(Engine::new(Recording::default()), receiver);
        for reply in replies {
            reply.blocking_recv().unwrap().unwrap();
        }
        recording
    }

    fn movement(x: i16, y: i16, buttons: u8, modifiers: u8) -> (Pointer, u8) {
        (Pointer::Move { x, y, buttons }, modifiers)
    }

    #[test]
    fn queued_motion_sums_each_adjacent_burst_and_acknowledges_every_frame() {
        let recording = run_queued([
            Command::Move(5, -12),
            Command::Move(-2, 4),
            Command::Move(1, 2),
            Command::Scroll(4, -5),
            Command::Scroll(8, 2),
        ]);
        assert_eq!(
            recording.pointer,
            [movement(4, -6, 0, 0), (Pointer::Scroll { x: 12, y: -3 }, 0)]
        );
    }

    #[test]
    fn queued_motion_preserves_pointer_and_key_boundaries() {
        let recording = run_queued([
            Command::MouseDown(1),
            Command::Move(1, 0),
            Command::Move(2, 0),
            Command::MouseUp(1),
            Command::Move(4, 0),
            Command::Click(2, 1),
            Command::Move(5, 0),
            Command::Down(0xe0),
            Command::Move(6, 0),
            Command::Up(0xe0),
            Command::Move(7, 0),
            Command::Scroll(0, 8),
            Command::Move(9, 0),
        ]);
        let button = |button, down| {
            (
                Pointer::Button {
                    button,
                    down,
                    count: 1,
                },
                0,
            )
        };
        assert_eq!(recording.events, [(0xe0, true, 1), (0xe0, false, 0)]);
        assert_eq!(
            recording.pointer,
            [
                button(1, true),
                movement(3, 0, 1, 0),
                button(1, false),
                movement(4, 0, 0, 0),
                button(2, true),
                button(2, false),
                movement(5, 0, 0, 0),
                movement(6, 0, 0, 1),
                movement(7, 0, 0, 0),
                (Pointer::Scroll { x: 0, y: 8 }, 0),
                movement(9, 0, 0, 0),
            ]
        );
    }

    #[test]
    fn queued_motion_splits_before_overflow_in_either_axis() {
        let recording = run_queued([
            Command::Move(i16::MAX, 1),
            Command::Move(1, 2),
            Command::Move(1, 3),
            Command::Scroll(2, i16::MIN),
            Command::Scroll(3, -1),
            Command::Scroll(-1, -3),
        ]);
        assert_eq!(
            recording.pointer,
            [
                movement(i16::MAX, 1, 0, 0),
                movement(2, 5, 0, 0),
                (Pointer::Scroll { x: 2, y: i16::MIN }, 0),
                (Pointer::Scroll { x: 2, y: -4 }, 0),
            ]
        );
    }

    #[test]
    fn failed_session_discards_queued_input_before_release_and_replacement() {
        let (sender, receiver) = mpsc::sync_channel(64);
        let input = InputHandle { sender };
        let session = Arc::new(InputSession::default());
        let down = input.submit_scoped(Command::Down(0xe0), &session).unwrap();
        let failure = input
            .submit_scoped(Command::Text("blocked".into()), &session)
            .unwrap();
        let stale_release = input.submit_scoped(Command::Release, &session).unwrap();
        let stale_down = input.submit_scoped(Command::Down(4), &session).unwrap();
        let release = input.submit(Command::Release).unwrap();
        let replacement = Arc::new(InputSession::default());
        let next = input.submit_scoped(Command::Down(5), &replacement).unwrap();
        let expired = Arc::new(InputSession::default());
        expired.renew(Instant::now() - LEASE);
        let stale_move = input.submit_scoped(Command::Move(1, 0), &expired).unwrap();
        drop(input);

        let recording = run_executor(Engine::new(Recording::default()), receiver);
        for reply in [down, release, next] {
            reply.blocking_recv().unwrap().unwrap();
        }
        assert!(failure.blocking_recv().unwrap().is_err());
        for reply in [stale_release, stale_down, stale_move] {
            assert!(reply.blocking_recv().is_err());
        }
        assert!(recording.pointer.is_empty());
        assert_eq!(
            recording.events,
            [
                (0xe0, true, 1),
                (0xe0, false, 0),
                (5, true, 0),
                (5, false, 0)
            ]
        );
    }

    #[test]
    fn volume_hold_repeats_until_release_or_lease_expiry() {
        let now = Instant::now();
        let mut engine = Engine::new(Recording::default());
        engine.apply(Command::Down(0x80), now).unwrap();
        engine.tick(now + REPEAT_DELAY).unwrap();
        assert_eq!(engine.adapter.events, [(0x80, true, 0), (0x80, true, 0)]);
        engine.apply(Command::Up(0x80), now + REPEAT_DELAY).unwrap();
        engine.tick(now + REPEAT_DELAY + REPEAT_INTERVAL).unwrap();
        assert_eq!(engine.adapter.events.last(), Some(&(0x80, false, 0)));
        assert_eq!(engine.adapter.events.len(), 3);
        engine
            .apply(Command::Down(0x81), now + REPEAT_DELAY)
            .unwrap();
        engine.tick(now + REPEAT_DELAY + LEASE).unwrap();
        assert_eq!(engine.adapter.events.last(), Some(&(0x81, false, 0)));
        assert!(engine.held.is_empty());
        assert!(engine.repeat.is_none());
    }

    #[test]
    fn watchdog_releases_keys_and_stops_repeating() {
        let now = Instant::now();
        let mut engine = Engine::new(Recording::default());
        engine.apply(Command::Down(0xe0), now).unwrap();
        engine.apply(Command::Down(0x04), now).unwrap();
        engine.tick(now + REPEAT_DELAY).unwrap();
        assert_eq!(engine.adapter.events.last(), Some(&(0x04, true, 1)));
        engine.tick(now + LEASE).unwrap();
        assert!(engine.held.is_empty());
        assert!(engine.repeat.is_none());
        assert_eq!(
            &engine.adapter.events[3..],
            &[(0x04, false, 1), (0xe0, false, 0)]
        );
    }

    #[test]
    fn executor_sleeps_until_repeat_or_lease_deadlines_and_blocks_when_idle() {
        let now = Instant::now();
        let mut engine = Engine::new(Recording::default());
        assert_eq!(engine.next_wake(), None);
        engine.apply(Command::Down(0x04), now).unwrap();
        assert_eq!(engine.next_wake(), Some(now + REPEAT_DELAY));
        engine.tick(now + REPEAT_DELAY).unwrap();
        assert_eq!(
            engine.next_wake(),
            Some(now + REPEAT_DELAY + REPEAT_INTERVAL)
        );
        engine.apply(Command::Up(0x04), now + REPEAT_DELAY).unwrap();
        assert_eq!(engine.next_wake(), Some(now + REPEAT_DELAY + LEASE));
        engine.tick(now + REPEAT_DELAY + LEASE).unwrap();
        assert_eq!(engine.next_wake(), None);
        assert!(engine.expired);
    }

    #[test]
    fn duplicate_down_is_idempotent_and_text_requires_released_modifiers() {
        let now = Instant::now();
        let mut engine = Engine::new(Recording::default());
        engine.apply(Command::Down(0xe0), now).unwrap();
        engine.apply(Command::Down(0xe0), now).unwrap();
        assert_eq!(engine.adapter.events.len(), 1);
        assert!(engine.apply(Command::Text("你好".into()), now).is_err());
        engine.apply(Command::Release, now).unwrap();
        engine.apply(Command::Text("你好 👋".into()), now).unwrap();
        assert_eq!(engine.adapter.text, "你好 👋");
    }

    #[test]
    fn heartbeat_extends_lease_and_chord_preserves_order() {
        let now = Instant::now();
        let mut engine = Engine::new(Recording::default());
        engine.apply(Command::Chord(vec![0xe3, 0x06]), now).unwrap();
        assert_eq!(
            engine.adapter.events,
            vec![
                (0xe3, true, 8),
                (0x06, true, 8),
                (0x06, false, 8),
                (0xe3, false, 0)
            ]
        );
        engine.apply(Command::Down(0x04), now).unwrap();
        engine
            .apply(Command::Heartbeat, now + Duration::from_millis(900))
            .unwrap();
        engine.tick(now + LEASE).unwrap();
        assert!(engine.held.contains(&0x04));
    }

    #[test]
    fn late_input_cannot_revive_an_expired_lease() {
        let now = Instant::now();
        let mut engine = Engine::new(Recording::default());
        engine.apply(Command::Down(0x04), now).unwrap();
        engine.tick(now + LEASE).unwrap();
        assert!(engine.apply(Command::Heartbeat, now + LEASE).is_err());
        assert!(engine.apply(Command::Down(0x04), now + LEASE).is_err());
        assert!(
            engine
                .apply(Command::Text("late".into()), now + LEASE)
                .is_err()
        );
        engine.apply(Command::Release, now + LEASE).unwrap();
        engine.apply(Command::Down(0x04), now + LEASE).unwrap();
        assert!(engine.held.contains(&0x04));
    }

    #[test]
    fn dragging_is_leased_and_releases_buttons_before_modifiers() {
        let now = Instant::now();
        let mut engine = Engine::new(Recording::default());
        engine.apply(Command::Down(0xe1), now).unwrap();
        engine.apply(Command::MouseDown(1), now).unwrap();
        engine.apply(Command::MouseDown(1), now).unwrap();
        engine.apply(Command::Move(20, -8), now).unwrap();
        assert_eq!(engine.adapter.pointer.len(), 2);
        assert_eq!(
            engine.adapter.pointer[1],
            (
                Pointer::Move {
                    x: 20,
                    y: -8,
                    buttons: 1
                },
                2
            )
        );
        engine.tick(now + LEASE).unwrap();
        assert_eq!(engine.buttons, 0);
        assert_eq!(
            engine.adapter.pointer.last(),
            Some(&(
                Pointer::Button {
                    button: 1,
                    down: false,
                    count: 1
                },
                2
            ))
        );
        assert!(engine.apply(Command::MouseDown(1), now + LEASE).is_err());
        assert!(engine.apply(Command::Move(1, 0), now + LEASE).is_err());
    }

    #[test]
    fn double_click_preserves_native_click_counts() {
        let mut engine = Engine::new(Recording::default());
        engine.apply(Command::Click(1, 2), Instant::now()).unwrap();
        assert_eq!(
            engine
                .adapter
                .pointer
                .iter()
                .map(|(event, _)| event)
                .collect::<Vec<_>>(),
            vec![
                &Pointer::Button {
                    button: 1,
                    down: true,
                    count: 1
                },
                &Pointer::Button {
                    button: 1,
                    down: false,
                    count: 1
                },
                &Pointer::Button {
                    button: 1,
                    down: true,
                    count: 2
                },
                &Pointer::Button {
                    button: 1,
                    down: false,
                    count: 2
                },
            ]
        );
        assert_eq!(engine.buttons, 0);
    }
}
