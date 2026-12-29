//! All SDK handles stay here, on the owner thread. Callback payloads are copied
//! primitives; contexts belong to the SDK until its userDataFree callback.
use super::{abi::*, types};
use std::{
    collections::VecDeque,
    ffi::c_void,
    marker::PhantomData,
    rc::Rc,
    sync::{
        atomic::{AtomicBool, AtomicU8, AtomicUsize, Ordering},
        Arc, Mutex,
    },
};

#[derive(Clone)]
pub struct InviteData {
    pub sender: u64,
    pub channel: u64,
    pub message: u64,
    pub application: u64,
    pub parent_application: u64,
    pub kind: i32,
    pub valid: bool,
    pub party: String,
    pub session: String,
}
pub enum Event {
    Status(i32),
    Expiring,
    Authorized {
        ok: bool,
        code: String,
        redirect: String,
        failure: Option<types::SdkError>,
    },
    TokenUpdated(bool),
    Ended(u64),
    RoomsChanged,
    CallChanged(u64, i32),
    Participants(u64),
    Speaking(u64, u64, bool),
    Devices(bool, Vec<types::Device>),
    DeviceResult(u64),
    Input(bool),
    SocialChanged,
    SocialResult(bool),
    Invite(InviteData),
    Join(String),
    AcceptedInvite(String),
}
pub struct Envelope {
    pub epoch: u64,
    pub event: Event,
}
#[derive(Default)]
pub struct Events {
    queue: Mutex<VecDeque<Envelope>>,
    completions: Mutex<VecDeque<Envelope>>,
    pub overflow: AtomicBool,
    pub allocated: AtomicUsize,
    pub freed: AtomicUsize,
    teardown_allocated: AtomicUsize,
    teardown_freed: AtomicUsize,
    // The SDK populates its selectable-device cache asynchronously. Device
    // setters can report "Device not found" until both initial queries return.
    enumerated_devices: AtomicU8,
}
impl Events {
    fn push(&self, epoch: u64, event: Event) {
        if matches!(
            event,
            Event::Authorized { .. }
                | Event::TokenUpdated(_)
                | Event::Ended(_)
                | Event::DeviceResult(_)
                | Event::SocialResult(_)
                | Event::AcceptedInvite(_)
        ) {
            // Only bounded one-shot issuances write here. Recurring callbacks
            // cannot consume these slots, including during a single SDK pump.
            if let Ok(mut queue) = self.completions.lock() {
                if queue.len() < 128 {
                    queue.push_back(Envelope { epoch, event });
                } else {
                    self.overflow.store(true, Ordering::Release);
                }
            } else {
                self.overflow.store(true, Ordering::Release);
            }
            return;
        }
        if let Ok(mut queue) = self.queue.lock() {
            // Coalesce high-rate observations inside the notification lane.
            // They cannot consume the independent completion slots above.
            if is_observation(&event) {
                if let Some(old) = queue
                    .iter_mut()
                    .find(|old| old.epoch == epoch && same_observation(&old.event, &event))
                {
                    old.event = event;
                    return;
                }
                if queue.iter().filter(|e| is_observation(&e.event)).count() >= 1024 {
                    self.overflow.store(true, Ordering::Release);
                    return;
                }
            }
            if queue.len() < 4096 {
                queue.push_back(Envelope { epoch, event });
            } else {
                self.overflow.store(true, Ordering::Release);
            }
        } else {
            self.overflow.store(true, Ordering::Release);
        }
    }
    pub fn drain(&self) -> Vec<Envelope> {
        let mut events: Vec<_> = self
            .queue
            .lock()
            .map(|mut q| q.drain(..).collect())
            .unwrap_or_default();
        if let Ok(mut completions) = self.completions.lock() {
            events.extend(completions.drain(..));
        }
        events
    }
    fn pending(&self) -> usize {
        self.allocated
            .load(Ordering::Acquire)
            .saturating_sub(self.freed.load(Ordering::Acquire))
            .saturating_add(self.completions.lock().map(|q| q.len()).unwrap_or(128))
    }
    fn pending_teardown(&self) -> usize {
        self.teardown_allocated
            .load(Ordering::Acquire)
            .saturating_sub(self.teardown_freed.load(Ordering::Acquire))
            .saturating_add(
                self.completions
                    .lock()
                    .map(|q| {
                        q.iter()
                            .filter(|e| matches!(e.event, Event::Ended(_)))
                            .count()
                    })
                    .unwrap_or(8),
            )
    }
}
fn is_observation(event: &Event) -> bool {
    matches!(
        event,
        Event::RoomsChanged
            | Event::Participants(_)
            | Event::Speaking(..)
            | Event::Devices(..)
            | Event::Input(_)
            | Event::SocialChanged
            | Event::Expiring
    )
}
fn same_observation(a: &Event, b: &Event) -> bool {
    match (a, b) {
        (Event::RoomsChanged, Event::RoomsChanged)
        | (Event::SocialChanged, Event::SocialChanged)
        | (Event::Expiring, Event::Expiring)
        | (Event::Input(_), Event::Input(_)) => true,
        (Event::Participants(a), Event::Participants(b)) => a == b,
        (Event::Speaking(ac, au, _), Event::Speaking(bc, bu, _)) => ac == bc && au == bu,
        (Event::Devices(a, _), Event::Devices(b, _)) => a == b,
        _ => false,
    }
}
struct Context {
    api: &'static Api,
    events: Arc<Events>,
    epoch: u64,
    tag: u64,
    teardown: bool,
    device: Option<(Arc<DeviceBatch>, u8)>,
}
impl Context {
    fn emit(&self, e: Event) {
        self.events.push(self.epoch, e);
    }
}
unsafe extern "C" fn free_context(data: *mut c_void) {
    if !data.is_null() {
        let context = Box::from_raw(data.cast::<Context>());
        context.events.freed.fetch_add(1, Ordering::Relaxed);
        if context.teardown {
            context
                .events
                .teardown_freed
                .fetch_add(1, Ordering::Relaxed);
        }
        // No SDK calls and no actor references in the context destructor.
    }
}
unsafe fn ctx<'a>(data: *mut c_void) -> &'a Context {
    &*data.cast::<Context>()
}
unsafe fn take_string(api: &Api, value: StringSpan, limit: usize) -> String {
    let text = if value.size <= limit && !value.ptr.is_null() {
        String::from_utf8_lossy(std::slice::from_raw_parts(value.ptr, value.size)).into_owned()
    } else {
        String::new()
    };
    if !value.ptr.is_null() {
        (api.Discord_Free)(value.ptr.cast());
    }
    text
}
unsafe fn result(api: &Api, value: *mut ResultHandle) -> bool {
    if value.is_null() {
        return false;
    }
    let ok = (api.Discord_ClientResult_Successful)(value);
    (api.Discord_ClientResult_Drop)(value);
    // The wrapper pointer itself is callback-owned storage, not Discord_Alloc.
    ok
}
unsafe extern "C" fn status(s: i32, _: i32, _: i32, d: *mut c_void) {
    ctx(d).emit(Event::Status(s));
}
unsafe extern "C" fn expiring(d: *mut c_void) {
    ctx(d).emit(Event::Expiring);
}
unsafe extern "C" fn auth(
    r: *mut ResultHandle,
    code: StringSpan,
    redirect: StringSpan,
    d: *mut c_void,
) {
    let c = ctx(d);
    let failure = if !r.is_null() && !(c.api.Discord_ClientResult_Successful)(r) {
        Some(types::SdkError {
            error_type: (c.api.Discord_ClientResult_Type)(r),
            error_code: (c.api.Discord_ClientResult_ErrorCode)(r),
            status: (c.api.Discord_ClientResult_Status)(r),
        })
    } else {
        None
    };
    let ok = result(c.api, r);
    let code = take_string(c.api, code, 8192);
    let redirect = take_string(c.api, redirect, 2048);
    c.emit(Event::Authorized {
        ok,
        code,
        redirect,
        failure,
    });
}
unsafe extern "C" fn token(r: *mut ResultHandle, d: *mut c_void) {
    let c = ctx(d);
    c.emit(Event::TokenUpdated(result(c.api, r)));
}
unsafe extern "C" fn ended(d: *mut c_void) {
    let c = ctx(d);
    c.emit(Event::Ended(c.tag));
}
unsafe extern "C" fn rooms(_: u64, d: *mut c_void) {
    ctx(d).emit(Event::RoomsChanged);
}
unsafe extern "C" fn voice(_: u64, _: u64, _: bool, d: *mut c_void) {
    ctx(d).emit(Event::RoomsChanged);
}
unsafe extern "C" fn call_status(s: i32, _: i32, _: i32, d: *mut c_void) {
    let c = ctx(d);
    c.emit(Event::CallChanged(c.tag, s));
}
unsafe extern "C" fn participants(_: u64, _: bool, d: *mut c_void) {
    let c = ctx(d);
    c.emit(Event::Participants(c.tag));
}
unsafe extern "C" fn voice_state(_: u64, d: *mut c_void) {
    let c = ctx(d);
    c.emit(Event::Participants(c.tag));
}
unsafe extern "C" fn speaking(user: u64, active: bool, d: *mut c_void) {
    let c = ctx(d);
    c.emit(Event::Speaking(c.tag, user, active));
}
unsafe extern "C" fn input(active: bool, d: *mut c_void) {
    ctx(d).emit(Event::Input(active));
}
unsafe extern "C" fn device_result(r: *mut ResultHandle, d: *mut c_void) {
    let c = ctx(d);
    let error = if !r.is_null() && !(c.api.Discord_ClientResult_Successful)(r) {
        Some(types::SdkError {
            error_type: (c.api.Discord_ClientResult_Type)(r),
            error_code: (c.api.Discord_ClientResult_ErrorCode)(r),
            status: (c.api.Discord_ClientResult_Status)(r),
        })
    } else {
        None
    };
    let ok = result(c.api, r);
    if let Some((batch, bit)) = c.device.as_ref() {
        if !ok {
            if let Ok(mut failure) = batch.failure.lock() {
                failure.get_or_insert(DeviceFailure {
                    input: *bit == 1,
                    error,
                });
            }
        }
        batch
            .state
            .fetch_or(*bit | if ok { 0 } else { 4 }, Ordering::AcqRel);
        c.emit(Event::DeviceResult(batch.tag));
    }
}
unsafe extern "C" fn social_result(r: *mut ResultHandle, d: *mut c_void) {
    let c = ctx(d);
    c.emit(Event::SocialResult(result(c.api, r)));
}
unsafe extern "C" fn social(_: u64, _: bool, d: *mut c_void) {
    ctx(d).emit(Event::SocialChanged);
}
unsafe extern "C" fn user(_: u64, d: *mut c_void) {
    ctx(d).emit(Event::SocialChanged);
}
unsafe fn devices(c: &Context, span: Span<AudioDevice>, is_input: bool) {
    let mut copied = vec![];
    if !span.ptr.is_null() {
        for i in 0..span.size {
            let item = span.ptr.add(i);
            if i < 256 {
                let mut id = StringSpan::default();
                let mut name = StringSpan::default();
                (c.api.Discord_AudioDevice_Id)(item, &mut id);
                (c.api.Discord_AudioDevice_Name)(item, &mut name);
                copied.push(types::Device {
                    id: take_string(c.api, id, 512),
                    name: take_string(c.api, name, 512),
                });
            }
            (c.api.Discord_AudioDevice_Drop)(item);
        }
        (c.api.Discord_Free)(span.ptr.cast());
    }
    c.emit(Event::Devices(is_input, copied));
}
unsafe extern "C" fn inputs(s: Span<AudioDevice>, d: *mut c_void) {
    let c = ctx(d);
    devices(c, s, true);
    c.events.enumerated_devices.fetch_or(1, Ordering::Release);
}
unsafe extern "C" fn outputs(s: Span<AudioDevice>, d: *mut c_void) {
    let c = ctx(d);
    devices(c, s, false);
    c.events.enumerated_devices.fetch_or(2, Ordering::Release);
}
unsafe extern "C" fn changed(i: Span<AudioDevice>, o: Span<AudioDevice>, d: *mut c_void) {
    let c = ctx(d);
    devices(c, i, true);
    devices(c, o, false);
}
unsafe extern "C" fn invite(i: *mut ActivityInvite, d: *mut c_void) {
    if i.is_null() {
        return;
    }
    let c = ctx(d);
    let a = c.api;
    let mut party = StringSpan::default();
    let mut session = StringSpan::default();
    (a.Discord_ActivityInvite_PartyId)(i, &mut party);
    (a.Discord_ActivityInvite_SessionId)(i, &mut session);
    let copied = InviteData {
        sender: (a.Discord_ActivityInvite_SenderId)(i),
        channel: (a.Discord_ActivityInvite_ChannelId)(i),
        message: (a.Discord_ActivityInvite_MessageId)(i),
        application: (a.Discord_ActivityInvite_ApplicationId)(i),
        parent_application: (a.Discord_ActivityInvite_ParentApplicationId)(i),
        kind: (a.Discord_ActivityInvite_Type)(i),
        valid: (a.Discord_ActivityInvite_IsValid)(i),
        party: take_string(a, party, 256),
        session: take_string(a, session, 256),
    };
    (a.Discord_ActivityInvite_Drop)(i);
    c.emit(Event::Invite(copied));
}
unsafe extern "C" fn join(s: StringSpan, d: *mut c_void) {
    let c = ctx(d);
    c.emit(Event::Join(take_string(c.api, s, 256)));
}
unsafe extern "C" fn accept_invite(r: *mut ResultHandle, s: StringSpan, d: *mut c_void) {
    let c = ctx(d);
    let ok = result(c.api, r);
    let secret = take_string(c.api, s, 256);
    if ok {
        c.emit(Event::AcceptedInvite(secret));
    } else {
        c.emit(Event::SocialResult(false));
    }
}

pub struct Friend {
    pub user_id: u64,
    pub row: types::Relationship,
}
pub struct UserProfile {
    pub display_name: String,
    pub avatar_url: Option<String>,
}
pub struct Participant {
    pub user_id: u64,
    pub muted: Option<bool>,
    pub deafened: Option<bool>,
}
pub struct Sdk {
    api: &'static Api,
    client: Box<Client>,
    call: Option<(u64, Box<Call>)>,
    pub events: Arc<Events>,
    epoch: u64,
    application: u64,
    pending_presence: Option<Presence>,
    pending_settings: Option<(u64, types::Settings)>,
    settings_serial: u64,
    device_batch: Option<Arc<DeviceBatch>>,
    settings_result: Option<(u64, bool)>,
    settings_failure: Option<(u64, DeviceFailure)>,
    settings_reported: Option<u64>,
    pending_end: VecDeque<u64>,
    pending_devices: bool,
    // Explicit !Send / !Sync, even if future SDK layouts become integers.
    _owner: PhantomData<Rc<()>>,
}
struct Presence {
    session: String,
    phase: String,
    size: usize,
    max: usize,
    joinable: bool,
}
struct DeviceBatch {
    tag: u64,
    // Input done, output done, any failure. Completion is independent of free.
    state: AtomicU8,
    failure: Mutex<Option<DeviceFailure>>,
}
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct DeviceFailure {
    pub input: bool,
    pub error: Option<types::SdkError>,
}
impl Sdk {
    pub fn can_issue(&self) -> bool {
        self.can_issue_n(1)
    }
    fn can_issue_n(&self, count: usize) -> bool {
        self.events.pending().saturating_add(count) <= 96
    }
    pub fn can_start_call(&self) -> bool {
        self.can_issue_n(6)
    }
    pub fn settings_applied(&self) -> bool {
        self.pending_settings.is_none()
            && self.device_batch.is_none()
            && self.settings_result == Some((self.settings_serial, true))
    }
    pub fn load(application: u64, epoch: u64) -> Result<Self, &'static str> {
        let api = super::abi::load()?;
        let mut sdk = Self {
            api,
            client: Box::default(),
            call: None,
            events: Arc::default(),
            epoch,
            application,
            pending_presence: None,
            pending_settings: None,
            settings_serial: 0,
            device_batch: None,
            settings_result: None,
            settings_failure: None,
            settings_reported: None,
            pending_end: VecDeque::new(),
            pending_devices: false,
            _owner: PhantomData,
        };
        unsafe {
            (api.Discord_Client_Init)(&mut *sdk.client);
            (api.Discord_Client_SetApplicationId)(&mut *sdk.client, application);
            // Global overrides cover a newly-created/recovered call before its
            // per-call controls and participant restrictions can be installed.
            (api.Discord_Client_SetSelfMuteAll)(&mut *sdk.client, true);
            (api.Discord_Client_SetSelfDeafAll)(&mut *sdk.client, true);
            (api.Discord_Client_SetHttpRequestTimeout)(&mut *sdk.client, 10_000);
            macro_rules! register {
                ($function:ident,$cb:ident) => {{
                    let data = sdk.context(0);
                    (api.$function)(&mut *sdk.client, $cb, free_context, data);
                }};
            }
            register!(Discord_Client_SetStatusChangedCallback, status);
            register!(Discord_Client_SetTokenExpirationCallback, expiring);
            register!(Discord_Client_SetVoiceParticipantChangedCallback, voice);
            register!(Discord_Client_SetLobbyCreatedCallback, rooms);
            register!(Discord_Client_SetLobbyDeletedCallback, rooms);
            register!(Discord_Client_SetLobbyUpdatedCallback, rooms);
            register!(Discord_Client_SetDeviceChangeCallback, changed);
            register!(Discord_Client_SetNoAudioInputCallback, input);
            register!(Discord_Client_SetRelationshipCreatedCallback, social);
            register!(Discord_Client_SetRelationshipDeletedCallback, social);
            register!(Discord_Client_SetRelationshipGroupsUpdatedCallback, user);
            register!(Discord_Client_SetUserUpdatedCallback, user);
            register!(Discord_Client_SetActivityInviteCreatedCallback, invite);
            register!(Discord_Client_SetActivityInviteUpdatedCallback, invite);
            register!(Discord_Client_SetActivityJoinCallback, join);
            (api.Discord_Client_SetNoiseCancellation)(&mut *sdk.client, false); // No Krisp dependencies.
            if let Ok(exe) = std::env::current_exe().and_then(|p| p.canonicalize()) {
                // Fixed installed CivUp executable, never an argument supplied by UI/invite.
                let command = format!("\"{}\"", exe.display());
                (api.Discord_Client_RegisterLaunchCommand)(
                    &mut *sdk.client,
                    application,
                    StringSpan::input(&command),
                );
            }
        }
        Ok(sdk)
    }
    fn context(&self, tag: u64) -> *mut c_void {
        self.events.allocated.fetch_add(1, Ordering::Relaxed);
        Box::into_raw(Box::new(Context {
            api: self.api,
            events: self.events.clone(),
            epoch: self.epoch,
            tag,
            teardown: false,
            device: None,
        }))
        .cast()
    }
    pub fn pump(&mut self) {
        unsafe {
            (self.api.Discord_RunCallbacks)();
        }
        self.flush_end_calls();
        self.flush_settings();
        if self.pending_devices && self.can_issue_n(2) {
            self.refresh_devices();
        }
        if self.can_issue() {
            if let Some(p) = self.pending_presence.take() {
                self.presence(Some((&p.session, &p.phase, p.size, p.max, p.joinable)));
            }
        }
    }
    pub fn status(&mut self) -> i32 {
        unsafe { (self.api.Discord_Client_GetStatus)(&mut *self.client) }
    }
    pub fn authorize(&mut self) -> String {
        if !self.can_issue() {
            return String::new();
        }
        unsafe {
            let a = self.api;
            let mut verifier = Verifier::default();
            let mut challenge = Challenge::default();
            let mut args = AuthArgs::default();
            let mut text = StringSpan::default();
            (a.Discord_Client_CreateAuthorizationCodeVerifier)(&mut *self.client, &mut verifier);
            (a.Discord_AuthorizationCodeVerifier_Verifier)(&mut verifier, &mut text);
            let secret = take_string(a, text, 512);
            (a.Discord_AuthorizationCodeVerifier_Challenge)(&mut verifier, &mut challenge);
            (a.Discord_AuthorizationArgs_Init)(&mut args);
            (a.Discord_AuthorizationArgs_SetClientId)(&mut args, self.application);
            (a.Discord_AuthorizationArgs_SetScopes)(
                &mut args,
                StringSpan::input("openid sdk.social_layer identify"),
            );
            (a.Discord_AuthorizationArgs_SetCodeChallenge)(&mut args, &mut challenge);
            let context = self.context(0);
            (a.Discord_Client_Authorize)(&mut *self.client, &mut args, auth, free_context, context);
            (a.Discord_AuthorizationArgs_Drop)(&mut args);
            (a.Discord_AuthorizationCodeChallenge_Drop)(&mut challenge);
            (a.Discord_AuthorizationCodeVerifier_Drop)(&mut verifier);
            secret
        }
    }
    pub fn install_token(&mut self, access: &str) {
        if !self.can_issue() {
            self.events.push(self.epoch, Event::TokenUpdated(false));
            return;
        }
        let context = self.context(0);
        unsafe {
            (self.api.Discord_Client_UpdateToken)(
                &mut *self.client,
                1,
                StringSpan::input(access),
                token,
                free_context,
                context,
            );
        }
    }
    pub fn connect(&mut self) {
        unsafe {
            (self.api.Discord_Client_Connect)(&mut *self.client);
        }
    }
    pub fn current_user(&mut self) -> Option<u64> {
        unsafe {
            let mut user = User::default();
            if !(self.api.Discord_Client_GetCurrentUserV2)(&mut *self.client, &mut user) {
                return None;
            }
            let id = (self.api.Discord_UserHandle_Id)(&mut user);
            (self.api.Discord_UserHandle_Drop)(&mut user);
            Some(id)
        }
    }
    pub fn refresh_devices(&mut self) {
        self.pending_devices = !self.can_issue_n(2);
        if self.pending_devices {
            return;
        }
        let i = self.context(0);
        let o = self.context(0);
        unsafe {
            (self.api.Discord_Client_GetInputDevices)(&mut *self.client, inputs, free_context, i);
            (self.api.Discord_Client_GetOutputDevices)(&mut *self.client, outputs, free_context, o);
        }
    }
    pub fn settings(&mut self, s: &types::Settings) {
        self.settings_serial += 1;
        self.settings_result = None;
        self.settings_failure = None;
        self.pending_settings = Some((self.settings_serial, s.clone()));
        self.ptt_safety_release();
        self.silence();
        self.flush_settings();
    }
    fn settle_settings(&mut self) {
        if let Some(batch) = self.device_batch.as_ref() {
            let state = batch.state.load(Ordering::Acquire);
            if state & 3 != 3 {
                return;
            }
            if batch.tag == self.settings_serial && self.pending_settings.is_none() {
                self.settings_result = Some((batch.tag, state & 4 == 0));
                self.settings_failure = batch
                    .failure
                    .lock()
                    .ok()
                    .and_then(|failure| failure.map(|failure| (batch.tag, failure)));
            }
            self.device_batch = None;
        }
    }
    pub fn device_result(&mut self, tag: u64) -> Option<bool> {
        self.settle_settings();
        let (current, ok) = self.settings_result?;
        if tag != current || current != self.settings_serial || self.settings_reported == Some(tag)
        {
            return None;
        }
        self.settings_reported = Some(tag);
        Some(ok)
    }
    pub fn device_failure(&self, tag: u64) -> Option<DeviceFailure> {
        self.settings_failure
            .filter(|(current, _)| *current == tag && tag == self.settings_serial)
            .map(|(_, failure)| failure)
    }
    fn flush_settings(&mut self) {
        self.settle_settings();
        if self.device_batch.is_some()
            || self.events.enumerated_devices.load(Ordering::Acquire) & 3 != 3
            || !self.can_issue_n(2)
        {
            return;
        }
        let Some((tag, s)) = self.pending_settings.take() else {
            return;
        };
        let batch = Arc::new(DeviceBatch {
            tag,
            state: AtomicU8::new(0),
            failure: Mutex::new(None),
        });
        self.device_batch = Some(batch.clone());
        unsafe {
            let a = self.api;
            (a.Discord_Client_SetInputVolume)(&mut *self.client, s.input_volume);
            (a.Discord_Client_SetOutputVolume)(&mut *self.client, s.output_volume);
            (a.Discord_Client_SetNoiseSuppression)(&mut *self.client, s.noise_suppression);
            (a.Discord_Client_SetEchoCancellation)(&mut *self.client, s.echo_cancellation);
            (a.Discord_Client_SetAutomaticGainControl)(&mut *self.client, s.automatic_gain_control);
            let mut default = StringSpan::default();
            (a.Discord_Client_GetDefaultAudioDeviceId)(&mut default);
            let default = take_string(a, default, 512);
            let i = self.context(tag);
            let o = self.context(tag);
            (*i.cast::<Context>()).device = Some((batch.clone(), 1));
            (*o.cast::<Context>()).device = Some((batch, 2));
            (a.Discord_Client_SetInputDevice)(
                &mut *self.client,
                StringSpan::input(s.input_device_id.as_deref().unwrap_or(&default)),
                device_result,
                free_context,
                i,
            );
            (a.Discord_Client_SetOutputDevice)(
                &mut *self.client,
                StringSpan::input(s.output_device_id.as_deref().unwrap_or(&default)),
                device_result,
                free_context,
                o,
            );
            if let Some((_, call)) = self.call.as_mut() {
                (a.Discord_Call_SetPTTActive)(&mut **call, false);
                (a.Discord_Call_SetAudioMode)(
                    &mut **call,
                    if s.audio_mode == "ptt" { 2 } else { 1 },
                );
                (a.Discord_Call_SetPTTReleaseDelay)(&mut **call, s.ptt_release_delay);
                (a.Discord_Call_SetVADThreshold)(&mut **call, s.vad_automatic, s.vad_threshold);
            }
        }
    }
    pub fn lobby_ready(&mut self, lobby: u64) -> bool {
        unsafe {
            let mut handle = Lobby::default();
            let ok =
                (self.api.Discord_Client_GetLobbyHandle)(&mut *self.client, lobby, &mut handle);
            if ok {
                (self.api.Discord_LobbyHandle_Drop)(&mut handle);
            }
            ok
        }
    }
    pub fn start_call(&mut self, lobby: u64, intent: u64) -> bool {
        if self.call.is_some() || !self.can_issue_n(6) {
            return false;
        }
        unsafe {
            let a = self.api;
            let mut call = Box::<Call>::default();
            if !(a.Discord_Client_StartCall)(&mut *self.client, lobby, &mut *call)
                && !(a.Discord_Client_GetCall)(&mut *self.client, lobby, &mut *call)
            {
                return false;
            }
            macro_rules! register {
                ($function:ident,$cb:ident) => {{
                    let data = self.context(intent);
                    (a.$function)(&mut *call, $cb, free_context, data);
                }};
            }
            register!(Discord_Call_SetStatusChangedCallback, call_status);
            register!(Discord_Call_SetParticipantChangedCallback, participants);
            register!(Discord_Call_SetOnVoiceStateChangedCallback, voice_state);
            register!(Discord_Call_SetSpeakingStatusChangedCallback, speaking);
            self.call = Some((lobby, call));
            true
        }
    }
    pub fn call_status(&mut self) -> i32 {
        self.call.as_mut().map_or(0, |(_, c)| unsafe {
            (self.api.Discord_Call_GetStatus)(&mut **c)
        })
    }
    pub fn effective_mute(&mut self) -> Option<(bool, bool)> {
        self.call.as_mut().map(|(_, c)| unsafe {
            (
                (self.api.Discord_Call_GetSelfMute)(&mut **c),
                (self.api.Discord_Call_GetSelfDeaf)(&mut **c),
            )
        })
    }
    pub fn self_mute(&mut self, muted: bool, deafened: bool) {
        if let Some((_, c)) = self.call.as_mut() {
            unsafe {
                (self.api.Discord_Call_SetSelfMute)(&mut **c, muted);
                (self.api.Discord_Call_SetSelfDeaf)(&mut **c, deafened);
                (self.api.Discord_Client_SetSelfMuteAll)(&mut *self.client, muted);
                (self.api.Discord_Client_SetSelfDeafAll)(&mut *self.client, deafened);
            }
        }
    }
    pub fn ptt(&mut self, active: bool) {
        if let Some((_, c)) = self.call.as_mut() {
            unsafe {
                (self.api.Discord_Call_SetPTTActive)(&mut **c, active);
            }
        }
    }
    pub fn ptt_release_delay(&mut self, delay: u32) {
        if let Some((_, call)) = self.call.as_mut() {
            unsafe {
                (self.api.Discord_Call_SetPTTReleaseDelay)(&mut **call, delay);
            }
        }
    }
    pub fn ptt_safety_release(&mut self) {
        self.ptt_release_delay(0);
        self.ptt(false);
    }
    pub fn peer(&mut self, id: u64, muted: bool, volume: f32) {
        if let Some((_, c)) = self.call.as_mut() {
            unsafe {
                (self.api.Discord_Call_SetLocalMute)(&mut **c, id, muted);
                (self.api.Discord_Call_SetParticipantVolume)(&mut **c, id, volume);
            }
        }
    }
    pub fn end_calls(&mut self, tag: u64) -> bool {
        self.silence();
        if let Some((_, mut call)) = self.call.take() {
            unsafe {
                (self.api.Discord_Call_Drop)(&mut *call);
            }
        }
        if !self.pending_end.contains(&tag) {
            // The actor has one ordinary barrier and, at shutdown, one final proof.
            if self.pending_end.len() >= 2 {
                return false;
            }
            self.pending_end.push_back(tag);
        }
        self.flush_end_calls();
        true
    }
    fn flush_end_calls(&mut self) {
        // Ordinary issuance stops at 96 (including undrained completions).
        // Eight independent slots are reserved. Accepted deferred tags are only
        // completed by actual SDK callbacks, never by local queue acceptance.
        while !self.pending_end.is_empty() && self.events.pending_teardown() < 8 {
            let tag = self.pending_end.pop_front().unwrap();
            unsafe {
                let data = self.context(tag);
                (*data.cast::<Context>()).teardown = true;
                self.events
                    .teardown_allocated
                    .fetch_add(1, Ordering::Relaxed);
                (self.api.Discord_Client_EndCalls)(&mut *self.client, ended, free_context, data);
            }
        }
    }
    pub fn silence(&mut self) {
        unsafe {
            (self.api.Discord_Client_SetSelfMuteAll)(&mut *self.client, true);
            (self.api.Discord_Client_SetSelfDeafAll)(&mut *self.client, true);
            // Includes any call recovered by the SDK that the actor has not adopted.
            let a = self.api;
            let mut calls = Span::<Call>::default();
            (a.Discord_Client_GetCalls)(&mut *self.client, &mut calls);
            if !calls.ptr.is_null() {
                for i in 0..calls.size {
                    let c = calls.ptr.add(i);
                    (a.Discord_Call_SetPTTActive)(c, false);
                    (a.Discord_Call_SetSelfMute)(c, true);
                    (a.Discord_Call_SetSelfDeaf)(c, true);
                    (a.Discord_Call_Drop)(c);
                }
                (a.Discord_Free)(calls.ptr.cast());
            }
        }
    }
    pub fn room_participants(&mut self, lobby: u64) -> Option<Vec<u64>> {
        unsafe {
            let a = self.api;
            let mut l = Lobby::default();
            let mut info = CallInfo::default();
            let mut ids = Span::<u64>::default();
            if !(a.Discord_Client_GetLobbyHandle)(&mut *self.client, lobby, &mut l) {
                return None;
            }
            let observed = (a.Discord_LobbyHandle_GetCallInfoHandle)(&mut l, &mut info);
            let participants = if observed {
                (a.Discord_CallInfoHandle_GetParticipants)(&mut info, &mut ids);
                let copied = self.copy_ids(ids);
                (a.Discord_CallInfoHandle_Drop)(&mut info);
                Some(copied)
            } else {
                None
            };
            (a.Discord_LobbyHandle_Drop)(&mut l);
            participants
        }
    }
    pub fn user_profile(&mut self, id: u64) -> Option<UserProfile> {
        unsafe {
            let a = self.api;
            let mut user = User::default();
            if !(a.Discord_Client_GetUser)(&mut *self.client, id, &mut user) {
                return None;
            }
            if (a.Discord_UserHandle_Id)(&mut user) != id {
                (a.Discord_UserHandle_Drop)(&mut user);
                return None;
            }
            let mut name = StringSpan::default();
            let mut avatar = StringSpan::default();
            (a.Discord_UserHandle_DisplayName)(&mut user, &mut name);
            (a.Discord_UserHandle_AvatarUrl)(&mut user, 1, 1, &mut avatar);
            let display_name = take_string(a, name, 512);
            let avatar = take_string(a, avatar, 2048);
            (a.Discord_UserHandle_Drop)(&mut user);
            Some(UserProfile {
                display_name,
                avatar_url: (!avatar.is_empty()).then_some(avatar),
            })
        }
    }
    unsafe fn copy_ids(&self, ids: Span<u64>) -> Vec<u64> {
        if ids.ptr.is_null() {
            return vec![];
        }
        let copied = std::slice::from_raw_parts(ids.ptr, ids.size.min(1000)).to_vec();
        (self.api.Discord_Free)(ids.ptr.cast());
        copied
    }
    pub fn call_participants(&mut self) -> Vec<Participant> {
        unsafe {
            let a = self.api;
            let mut span = Span::<u64>::default();
            let Some((_, c)) = self.call.as_mut() else {
                return vec![];
            };
            (a.Discord_Call_GetParticipants)(&mut **c, &mut span);
            let ids = if span.ptr.is_null() {
                vec![]
            } else {
                let ids = std::slice::from_raw_parts(span.ptr, span.size.min(1000)).to_vec();
                (a.Discord_Free)(span.ptr.cast());
                ids
            };
            ids.into_iter()
                .map(|user_id| {
                    let mut state = VoiceState::default();
                    let (muted, deafened) =
                        if (a.Discord_Call_GetVoiceStateHandle)(&mut **c, user_id, &mut state) {
                            let s = (
                                Some((a.Discord_VoiceStateHandle_SelfMute)(&mut state)),
                                Some((a.Discord_VoiceStateHandle_SelfDeaf)(&mut state)),
                            );
                            (a.Discord_VoiceStateHandle_Drop)(&mut state);
                            s
                        } else {
                            (None, None)
                        };
                    Participant {
                        user_id,
                        muted,
                        deafened,
                    }
                })
                .collect()
        }
    }
    pub fn friends(&mut self) -> Vec<Friend> {
        unsafe {
            let a = self.api;
            let mut span = Span::<Relationship>::default();
            (a.Discord_Client_GetRelationships)(&mut *self.client, &mut span);
            let mut friends = vec![];
            if !span.ptr.is_null() {
                for i in 0..span.size {
                    let r = span.ptr.add(i);
                    let kind = (a.Discord_RelationshipHandle_DiscordRelationshipType)(r);
                    if i < 10_000 && (1..=4).contains(&kind) {
                        let user_id = (a.Discord_RelationshipHandle_Id)(r);
                        let mut u = User::default();
                        if (a.Discord_RelationshipHandle_User)(r, &mut u) {
                            let mut name = StringSpan::default();
                            let mut username = StringSpan::default();
                            let mut avatar = StringSpan::default();
                            (a.Discord_UserHandle_DisplayName)(&mut u, &mut name);
                            (a.Discord_UserHandle_Username)(&mut u, &mut username);
                            (a.Discord_UserHandle_AvatarUrl)(&mut u, 1, 1, &mut avatar);
                            let online =
                                matches!((a.Discord_UserHandle_Status)(&mut u), 0 | 3 | 4 | 6);
                            let mut activity = Activity::default();
                            let playing =
                                (a.Discord_UserHandle_GameActivity)(&mut u, &mut activity);
                            if playing {
                                (a.Discord_Activity_Drop)(&mut activity);
                            }
                            let avatar = take_string(a, avatar, 2048);
                            let (kind, operations): (&str, &[&str]) = match kind {
                                1 => ("friend", &["block", "remove", "invite", "joinRequest"]),
                                2 => ("blocked", &["unblock"]),
                                3 => ("incoming", &["accept", "reject", "block"]),
                                _ => ("outgoing", &["cancel", "block"]),
                            };
                            friends.push(Friend {
                                user_id,
                                row: types::Relationship {
                                    relationship_id: types::opaque_id(),
                                    display_name: take_string(a, name, 512),
                                    username: take_string(a, username, 512),
                                    avatar_url: (!avatar.is_empty()).then_some(avatar),
                                    kind: kind.into(),
                                    online,
                                    playing,
                                    operations: operations
                                        .iter()
                                        .filter(|s| **s != "joinRequest" || playing)
                                        .map(|s| (*s).into())
                                        .collect(),
                                },
                            });
                            (a.Discord_UserHandle_Drop)(&mut u);
                        }
                    }
                    (a.Discord_RelationshipHandle_Drop)(r);
                }
                (a.Discord_Free)(span.ptr.cast());
            }
            friends
        }
    }
    pub fn relationship(&mut self, id: u64, operation: &str) -> bool {
        if !self.can_issue() {
            return false;
        }
        let a = self.api;
        let function = match operation {
            "accept" => a.Discord_Client_AcceptDiscordFriendRequest,
            "reject" => a.Discord_Client_RejectDiscordFriendRequest,
            "cancel" => a.Discord_Client_CancelDiscordFriendRequest,
            "block" => a.Discord_Client_BlockUser,
            "unblock" => a.Discord_Client_UnblockUser,
            "remove" => a.Discord_Client_RemoveDiscordAndGameFriend,
            _ => return false,
        };
        let data = self.context(0);
        unsafe {
            function(&mut *self.client, id, social_result, free_context, data);
        }
        true
    }
    pub fn friend_request(&mut self, username: &str) {
        if !self.can_issue() {
            return;
        }
        let data = self.context(0);
        unsafe {
            (self.api.Discord_Client_SendDiscordFriendRequest)(
                &mut *self.client,
                StringSpan::input(username),
                social_result,
                free_context,
                data,
            );
        }
    }
    pub fn send_invite(&mut self, id: u64) {
        if !self.can_issue() {
            return;
        }
        let data = self.context(0);
        unsafe {
            (self.api.Discord_Client_SendActivityInvite)(
                &mut *self.client,
                id,
                StringSpan::input(""),
                social_result,
                free_context,
                data,
            );
        }
    }
    pub fn send_join_request(&mut self, id: u64) {
        if !self.can_issue() {
            return;
        }
        let data = self.context(0);
        unsafe {
            (self.api.Discord_Client_SendActivityJoinRequest)(
                &mut *self.client,
                id,
                social_result,
                free_context,
                data,
            );
        }
    }
    pub fn accept_invite(&mut self, i: &InviteData) {
        if !self.can_issue() {
            return;
        }
        unsafe {
            let a = self.api;
            let mut invite = ActivityInvite::default();
            (a.Discord_ActivityInvite_Init)(&mut invite);
            (a.Discord_ActivityInvite_SetSenderId)(&mut invite, i.sender);
            (a.Discord_ActivityInvite_SetChannelId)(&mut invite, i.channel);
            (a.Discord_ActivityInvite_SetMessageId)(&mut invite, i.message);
            (a.Discord_ActivityInvite_SetApplicationId)(&mut invite, i.application);
            (a.Discord_ActivityInvite_SetParentApplicationId)(&mut invite, i.parent_application);
            (a.Discord_ActivityInvite_SetType)(&mut invite, i.kind);
            (a.Discord_ActivityInvite_SetIsValid)(&mut invite, i.valid);
            (a.Discord_ActivityInvite_SetPartyId)(&mut invite, StringSpan::input(&i.party));
            (a.Discord_ActivityInvite_SetSessionId)(&mut invite, StringSpan::input(&i.session));
            let data = self.context(0);
            if i.kind == 5 {
                (a.Discord_Client_SendActivityJoinRequestReply)(
                    &mut *self.client,
                    &mut invite,
                    social_result,
                    free_context,
                    data,
                );
            } else {
                (a.Discord_Client_AcceptActivityInvite)(
                    &mut *self.client,
                    &mut invite,
                    accept_invite,
                    free_context,
                    data,
                );
            }
            (a.Discord_ActivityInvite_Drop)(&mut invite);
        }
    }
    pub fn presence(&mut self, session: Option<(&str, &str, usize, usize, bool)>) {
        self.pending_presence = None;
        if let Some((session, phase, size, max, joinable)) = session {
            if !self.can_issue() {
                self.pending_presence = Some(Presence {
                    session: session.into(),
                    phase: phase.into(),
                    size,
                    max,
                    joinable,
                });
                return;
            }
        }
        unsafe {
            let a = self.api;
            let Some((session, phase, size, max, joinable)) = session else {
                (a.Discord_Client_ClearRichPresence)(&mut *self.client);
                return;
            };
            let mut activity = Activity::default();
            let mut party = Party::default();
            let mut secrets = Secrets::default();
            (a.Discord_Activity_Init)(&mut activity);
            (a.Discord_ActivityParty_Init)(&mut party);
            (a.Discord_ActivitySecrets_Init)(&mut secrets);
            (a.Discord_Activity_SetType)(&mut activity, 0);
            (a.Discord_Activity_SetSupportedPlatforms)(&mut activity, 1);
            let state = match phase {
                "open" => "In a lobby",
                "draft" | "swap" => "Drafting",
                "active" => "In a match",
                _ => "Playing Civ",
            };
            let mut state = StringSpan::input(state);
            let mut details = StringSpan::input("CivUp");
            (a.Discord_Activity_SetState)(&mut activity, &mut state);
            (a.Discord_Activity_SetDetails)(&mut activity, &mut details);
            (a.Discord_ActivityParty_SetId)(&mut party, StringSpan::input(session));
            (a.Discord_ActivityParty_SetCurrentSize)(&mut party, size.min(1000) as i32);
            (a.Discord_ActivityParty_SetMaxSize)(&mut party, max.clamp(1, 1000) as i32);
            if joinable {
                (a.Discord_Activity_SetParty)(&mut activity, &mut party);
                let secret = format!("civup://match/{session}");
                (a.Discord_ActivitySecrets_SetJoin)(&mut secrets, StringSpan::input(&secret));
                (a.Discord_Activity_SetSecrets)(&mut activity, &mut secrets);
            }
            let data = self.context(0);
            (a.Discord_Client_UpdateRichPresence)(
                &mut *self.client,
                &mut activity,
                social_result,
                free_context,
                data,
            );
            (a.Discord_ActivitySecrets_Drop)(&mut secrets);
            (a.Discord_ActivityParty_Drop)(&mut party);
            (a.Discord_Activity_Drop)(&mut activity);
        }
    }
    pub fn begin_disconnect(&mut self) {
        self.pending_presence = None;
        self.pending_settings = None;
        self.settings_serial += 1;
        self.settings_result = None;
        self.settings_failure = None;
        self.pending_devices = false;
        unsafe {
            (self.api.Discord_Client_AbortAuthorize)(&mut *self.client);
            (self.api.Discord_Client_ClearRichPresence)(&mut *self.client);
            (self.api.Discord_Client_Disconnect)(&mut *self.client);
        }
    }
    pub fn abort_authorize(&mut self) {
        self.pending_presence = None;
        self.pending_settings = None;
        self.settings_serial += 1;
        self.settings_result = None;
        self.settings_failure = None;
        self.pending_devices = false;
        unsafe {
            (self.api.Discord_Client_AbortAuthorize)(&mut *self.client);
        }
    }
}
impl Drop for Sdk {
    fn drop(&mut self) {
        // Actor calls only after the EndCalls + Disconnected handshake. The DLL
        // is process-lifetime; callbacks may free contexts after Client_Drop.
        unsafe {
            if let Some((_, mut call)) = self.call.take() {
                (self.api.Discord_Call_Drop)(&mut *call);
            }
            (self.api.Discord_Client_Drop)(&mut *self.client);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    struct HeldDevice {
        input: bool,
        id: String,
        callback: ResultCb,
        free: Free,
        data: usize,
    }
    static DEVICE_TEST: Mutex<()> = Mutex::new(());
    static HELD_DEVICES: Mutex<Vec<HeldDevice>> = Mutex::new(Vec::new());
    struct HeldEnumeration {
        input: bool,
        callback: DevicesCb,
        free: Free,
        data: usize,
    }
    static HELD_ENUMERATIONS: Mutex<Vec<HeldEnumeration>> = Mutex::new(Vec::new());
    static DEVICE_CACHE_READY: AtomicU8 = AtomicU8::new(0);
    static AVAILABLE_DEVICES: AtomicU8 = AtomicU8::new(0);
    static EARLY_DEVICE_SELECTIONS: AtomicUsize = AtomicUsize::new(0);
    unsafe fn hold_enumeration(input: bool, callback: DevicesCb, free: Free, data: *mut c_void) {
        HELD_ENUMERATIONS.lock().unwrap().push(HeldEnumeration {
            input,
            callback,
            free,
            data: data as usize,
        });
    }
    unsafe extern "C" fn enumerate_inputs(
        _: *mut Client,
        cb: DevicesCb,
        free: Free,
        data: *mut c_void,
    ) {
        hold_enumeration(true, cb, free, data);
    }
    unsafe extern "C" fn enumerate_outputs(
        _: *mut Client,
        cb: DevicesCb,
        free: Free,
        data: *mut c_void,
    ) {
        hold_enumeration(false, cb, free, data);
    }
    fn complete_enumeration(enumeration: HeldEnumeration, available: bool) {
        let bit = if enumeration.input { 1 } else { 2 };
        DEVICE_CACHE_READY.fetch_or(bit, Ordering::Release);
        if available {
            AVAILABLE_DEVICES.fetch_or(bit, Ordering::Release);
        }
        // Synchronous fake delivery; the synthetic Drop/Free functions are no-ops.
        let mut device = AudioDevice::default();
        let span = if available {
            Span {
                ptr: &mut device,
                size: 1,
            }
        } else {
            Span::default()
        };
        unsafe {
            (enumeration.callback)(span, enumeration.data as *mut c_void);
            (enumeration.free)(enumeration.data as *mut c_void);
        }
    }
    unsafe fn hold_device(
        input: bool,
        id: StringSpan,
        callback: ResultCb,
        free: Free,
        data: *mut c_void,
    ) {
        let bit = if input { 1 } else { 2 };
        let early = DEVICE_CACHE_READY.load(Ordering::Acquire) != 3;
        if early || AVAILABLE_DEVICES.load(Ordering::Acquire) & bit == 0 {
            // Match the pinned SDK's ValidationError when selection precedes
            // enumeration, or when enumeration finds no device of this kind.
            if early {
                EARLY_DEVICE_SELECTIONS.fetch_add(1, Ordering::Relaxed);
            }
            callback(&mut ResultHandle::default(), data);
            free(data);
            return;
        }
        let id = String::from_utf8_lossy(std::slice::from_raw_parts(id.ptr, id.size)).into_owned();
        HELD_DEVICES.lock().unwrap().push(HeldDevice {
            input,
            id,
            callback,
            free,
            data: data as usize,
        });
    }
    unsafe extern "C" fn hold_input(
        _: *mut Client,
        id: StringSpan,
        callback: ResultCb,
        free: Free,
        data: *mut c_void,
    ) {
        hold_device(true, id, callback, free, data);
    }
    unsafe extern "C" fn hold_output(
        _: *mut Client,
        id: StringSpan,
        callback: ResultCb,
        free: Free,
        data: *mut c_void,
    ) {
        hold_device(false, id, callback, free, data);
    }
    unsafe extern "C" fn device_success(result: *mut ResultHandle) -> bool {
        !(*result).opaque.is_null()
    }
    unsafe extern "C" fn device_error_type(_: *mut ResultHandle) -> i32 {
        6 // SDK ValidationError; no provider text is read or retained.
    }
    unsafe extern "C" fn system_default_device(out: *mut StringSpan) {
        *out = StringSpan::input("synthetic-system-default");
    }
    fn complete_device(device: &HeldDevice, ok: bool) {
        let mut result = ResultHandle {
            opaque: if ok {
                std::ptr::NonNull::<u8>::dangling().as_ptr().cast()
            } else {
                std::ptr::null_mut()
            },
        };
        unsafe {
            (device.callback)(&mut result, device.data as *mut c_void);
        }
    }
    fn release_devices(devices: Vec<HeldDevice>) {
        for device in devices {
            unsafe {
                (device.free)(device.data as *mut c_void);
            }
        }
    }
    fn device_sdk() -> Sdk {
        assert!(HELD_ENUMERATIONS.lock().unwrap().is_empty());
        assert!(HELD_DEVICES.lock().unwrap().is_empty());
        DEVICE_CACHE_READY.store(0, Ordering::Release);
        AVAILABLE_DEVICES.store(0, Ordering::Release);
        EARLY_DEVICE_SELECTIONS.store(0, Ordering::Relaxed);
        let mut api = Api::synthetic();
        api.Discord_Client_GetInputDevices = enumerate_inputs;
        api.Discord_Client_GetOutputDevices = enumerate_outputs;
        api.Discord_Client_SetInputDevice = hold_input;
        api.Discord_Client_SetOutputDevice = hold_output;
        api.Discord_ClientResult_Successful = device_success;
        api.Discord_ClientResult_Type = device_error_type;
        api.Discord_Client_GetDefaultAudioDeviceId = system_default_device;
        synthetic(Box::leak(Box::new(api)), 1)
    }
    fn enumerated_device_sdk() -> Sdk {
        let mut sdk = device_sdk();
        sdk.refresh_devices();
        for enumeration in std::mem::take(&mut *HELD_ENUMERATIONS.lock().unwrap()) {
            complete_enumeration(enumeration, true);
        }
        sdk.pump();
        sdk.events.drain();
        sdk
    }
    fn audio_settings(name: &str) -> types::Settings {
        types::Settings {
            input_device_id: Some(format!("{name}-mic")),
            output_device_id: Some(format!("{name}-speakers")),
            ..Default::default()
        }
    }
    #[test]
    fn cold_start_waits_for_both_device_lists_and_applies_only_latest_settings() {
        let _test = DEVICE_TEST.lock().unwrap();
        for first_input in [true, false] {
            let mut sdk = device_sdk();
            sdk.settings(&types::Settings::default());
            assert_eq!(EARLY_DEVICE_SELECTIONS.load(Ordering::Relaxed), 0);
            assert!(HELD_DEVICES.lock().unwrap().is_empty());
            assert!(!sdk.settings_applied());
            sdk.refresh_devices();
            let mut lists = std::mem::take(&mut *HELD_ENUMERATIONS.lock().unwrap());
            assert_eq!(lists.len(), 2);
            let first = lists
                .iter()
                .position(|list| list.input == first_input)
                .unwrap();
            complete_enumeration(lists.remove(first), true);
            sdk.pump();
            assert!(HELD_DEVICES.lock().unwrap().is_empty());
            sdk.settings(&audio_settings("unused"));
            sdk.settings(&audio_settings("latest"));
            // Recurring change notifications are not completion of the two
            // initial queries and cannot release the startup barrier early.
            let context = sdk.context(0);
            unsafe {
                changed(Span::default(), Span::default(), context);
                free_context(context);
            }
            sdk.pump();
            assert!(HELD_DEVICES.lock().unwrap().is_empty());
            complete_enumeration(lists.pop().unwrap(), true);
            sdk.pump();
            let devices = std::mem::take(&mut *HELD_DEVICES.lock().unwrap());
            assert_eq!(devices.len(), 2);
            assert_eq!(
                devices.iter().find(|device| device.input).unwrap().id,
                "latest-mic"
            );
            assert_eq!(
                devices.iter().find(|device| !device.input).unwrap().id,
                "latest-speakers"
            );
            assert!(!sdk.settings_applied());
            for device in &devices {
                complete_device(device, true);
            }
            sdk.pump();
            assert!(sdk.settings_applied());
            assert_eq!(EARLY_DEVICE_SELECTIONS.load(Ordering::Relaxed), 0);
            release_devices(devices);
            assert_eq!(
                sdk.events.allocated.load(Ordering::Acquire),
                sdk.events.freed.load(Ordering::Acquire)
            );
        }
    }
    #[test]
    fn startup_enumeration_and_selection_each_wait_for_callback_budget() {
        let _test = DEVICE_TEST.lock().unwrap();
        let mut sdk = device_sdk();
        sdk.events.allocated.store(96, Ordering::Release);
        sdk.settings(&types::Settings::default());
        sdk.refresh_devices();
        sdk.pump();
        assert!(sdk.pending_devices);
        assert!(HELD_ENUMERATIONS.lock().unwrap().is_empty());
        assert!(HELD_DEVICES.lock().unwrap().is_empty());
        sdk.events.freed.store(96, Ordering::Release);
        sdk.pump();
        let mut lists = std::mem::take(&mut *HELD_ENUMERATIONS.lock().unwrap());
        assert_eq!(lists.len(), 2);
        complete_enumeration(lists.pop().unwrap(), true);
        sdk.pump();
        assert!(HELD_DEVICES.lock().unwrap().is_empty());
        sdk.events.allocated.fetch_add(96, Ordering::AcqRel);
        complete_enumeration(lists.pop().unwrap(), true);
        sdk.pump();
        assert!(HELD_DEVICES.lock().unwrap().is_empty());
        assert!(!sdk.settings_applied());
        sdk.events.freed.fetch_add(96, Ordering::AcqRel);
        sdk.pump();
        let devices = std::mem::take(&mut *HELD_DEVICES.lock().unwrap());
        assert_eq!(devices.len(), 2);
        assert!(devices
            .iter()
            .all(|device| device.id == "synthetic-system-default"));
        for device in &devices {
            complete_device(device, true);
        }
        sdk.pump();
        assert!(sdk.settings_applied());
        assert_eq!(EARLY_DEVICE_SELECTIONS.load(Ordering::Relaxed), 0);
        release_devices(devices);
    }
    #[test]
    fn empty_enumeration_does_not_count_as_successful_device_selection() {
        let _test = DEVICE_TEST.lock().unwrap();
        for available_bits in [0u8, 1, 2] {
            let mut sdk = device_sdk();
            sdk.settings(&types::Settings::default());
            let tag = sdk.settings_serial;
            sdk.refresh_devices();
            let lists = std::mem::take(&mut *HELD_ENUMERATIONS.lock().unwrap());
            for list in lists {
                let bit = if list.input { 1 } else { 2 };
                complete_enumeration(list, available_bits & bit != 0);
            }
            sdk.pump();
            assert!(!sdk.settings_applied());
            let devices = std::mem::take(&mut *HELD_DEVICES.lock().unwrap());
            assert_eq!(devices.len(), available_bits.count_ones() as usize);
            for device in &devices {
                complete_device(device, true);
            }
            sdk.pump();
            assert_eq!(sdk.device_result(tag), Some(false));
            assert_eq!(
                sdk.device_failure(tag).unwrap().input,
                available_bits & 1 == 0
            );
            assert!(!sdk.settings_applied());
            assert_eq!(EARLY_DEVICE_SELECTIONS.load(Ordering::Relaxed), 0);
            release_devices(devices);
        }
    }
    #[test]
    fn cancelled_settings_cannot_run_when_late_enumerations_finish() {
        let _test = DEVICE_TEST.lock().unwrap();
        for disconnect in [false, true] {
            let mut sdk = device_sdk();
            sdk.settings(&types::Settings::default());
            sdk.refresh_devices();
            let lists = std::mem::take(&mut *HELD_ENUMERATIONS.lock().unwrap());
            if disconnect {
                sdk.begin_disconnect();
            } else {
                sdk.abort_authorize();
            }
            for list in lists {
                complete_enumeration(list, true);
            }
            sdk.pump();
            assert!(HELD_DEVICES.lock().unwrap().is_empty());
            assert!(!sdk.settings_applied());
            assert_eq!(
                sdk.events.allocated.load(Ordering::Acquire),
                sdk.events.freed.load(Ordering::Acquire)
            );
            let fresh = device_sdk();
            assert_eq!(fresh.events.enumerated_devices.load(Ordering::Acquire), 0);
        }
    }
    #[test]
    fn null_selections_use_the_sdk_default_id_and_report_the_failed_setter() {
        let _test = DEVICE_TEST.lock().unwrap();
        for failed_input in [true, false] {
            let mut sdk = enumerated_device_sdk();
            sdk.settings(&types::Settings::default());
            let tag = sdk.settings_serial;
            let devices = std::mem::take(&mut *HELD_DEVICES.lock().unwrap());
            assert_eq!(devices.len(), 2);
            assert!(devices
                .iter()
                .all(|device| device.id == "synthetic-system-default"));
            complete_device(
                devices
                    .iter()
                    .find(|device| device.input == failed_input)
                    .unwrap(),
                false,
            );
            sdk.pump();
            assert_eq!(sdk.device_result(tag), None);
            complete_device(
                devices
                    .iter()
                    .find(|device| device.input != failed_input)
                    .unwrap(),
                true,
            );
            sdk.pump();
            assert_eq!(sdk.device_result(tag), Some(false));
            assert_eq!(
                sdk.device_failure(tag),
                Some(DeviceFailure {
                    input: failed_input,
                    error: Some(types::SdkError {
                        error_type: 6,
                        error_code: 0,
                        status: 0
                    }),
                })
            );
            assert!(!sdk.settings_applied());
            release_devices(devices);
            sdk.events.drain();
            sdk.settings(&audio_settings("retry"));
            assert_eq!(sdk.device_failure(tag), None);
            assert_eq!(sdk.device_failure(sdk.settings_serial), None);
            let retry = std::mem::take(&mut *HELD_DEVICES.lock().unwrap());
            for device in &retry {
                complete_device(device, true);
            }
            sdk.pump();
            assert!(sdk.settings_applied());
            assert_eq!(sdk.device_failure(sdk.settings_serial), None);
            release_devices(retry);
        }
    }
    #[test]
    fn deferred_devices_remain_unapplied_until_both_real_callbacks_succeed() {
        let _test = DEVICE_TEST.lock().unwrap();
        let mut sdk = enumerated_device_sdk();
        let occupied = sdk.events.freed.load(Ordering::Acquire) + 96;
        sdk.events.allocated.store(occupied, Ordering::Release);
        sdk.settings(&audio_settings("b"));
        assert!(!sdk.settings_applied());
        sdk.pump();
        assert!(HELD_DEVICES.lock().unwrap().is_empty());
        sdk.events.freed.store(occupied, Ordering::Release);
        sdk.pump();
        let devices = std::mem::take(&mut *HELD_DEVICES.lock().unwrap());
        assert_eq!(devices.len(), 2);
        assert!(!sdk.settings_applied()); // Issued is not applied.
        let tag = sdk.settings_serial;
        complete_device(devices.iter().find(|d| !d.input).unwrap(), true);
        sdk.pump();
        assert!(!sdk.settings_applied());
        assert_eq!(sdk.device_result(tag), None);
        complete_device(devices.iter().find(|d| d.input).unwrap(), true);
        sdk.pump();
        assert!(sdk.settings_applied());
        assert_eq!(sdk.device_result(tag), Some(true));
        assert_eq!(sdk.device_result(tag), None);
        release_devices(devices);
        sdk.events.drain();
        sdk.settings(&audio_settings("c"));
        let current = sdk.settings_serial;
        let failed = std::mem::take(&mut *HELD_DEVICES.lock().unwrap());
        complete_device(failed.iter().find(|d| d.input).unwrap(), true);
        sdk.pump();
        assert!(!sdk.settings_applied());
        complete_device(failed.iter().find(|d| !d.input).unwrap(), false);
        sdk.pump();
        assert!(!sdk.settings_applied());
        assert_eq!(sdk.device_result(current), Some(false));
        release_devices(failed);
    }
    #[test]
    fn superseded_device_batch_finishes_before_latest_batch_and_old_failure_is_ignored() {
        let _test = DEVICE_TEST.lock().unwrap();
        let mut sdk = enumerated_device_sdk();
        sdk.settings(&audio_settings("a"));
        let old_tag = sdk.settings_serial;
        let a = std::mem::take(&mut *HELD_DEVICES.lock().unwrap());
        assert_eq!(a.iter().find(|d| d.input).unwrap().id, "a-mic");
        sdk.settings(&audio_settings("unused"));
        sdk.settings(&audio_settings("b"));
        let current = sdk.settings_serial;
        complete_device(a.iter().find(|d| d.input).unwrap(), false);
        sdk.pump();
        assert!(HELD_DEVICES.lock().unwrap().is_empty()); // B cannot physically overtake A.
        assert!(!sdk.settings_applied());
        complete_device(a.iter().find(|d| !d.input).unwrap(), true);
        sdk.pump();
        let stale = sdk.events.drain();
        let b = std::mem::take(&mut *HELD_DEVICES.lock().unwrap());
        assert_eq!(b.len(), 2);
        assert_eq!(b.iter().find(|d| d.input).unwrap().id, "b-mic");
        assert!(!sdk.settings_applied());
        complete_device(b.iter().find(|d| !d.input).unwrap(), true);
        sdk.pump();
        assert!(!sdk.settings_applied());
        complete_device(b.iter().find(|d| d.input).unwrap(), true);
        sdk.pump();
        assert!(sdk.settings_applied());
        for event in stale {
            if let Event::DeviceResult(tag) = event.event {
                assert_eq!(tag, old_tag);
                assert_eq!(sdk.device_result(tag), None);
            }
        }
        assert_eq!(sdk.device_result(current), Some(true));
        assert!(sdk.settings_applied());
        release_devices(a);
        release_devices(b);
    }
    static HELD_ENDS: Mutex<Vec<PendingEnd>> = Mutex::new(Vec::new());
    unsafe extern "C" fn hold_ends(_: *mut Client, callback: Done, free: Free, data: *mut c_void) {
        HELD_ENDS.lock().unwrap().push(PendingEnd {
            callback,
            free,
            data: data as usize,
        });
    }
    #[test]
    fn exhausted_teardown_reserve_defers_ordinary_and_shutdown_tags_until_userdata_frees() {
        let mut api = Api::synthetic();
        api.Discord_Client_EndCalls = hold_ends;
        let mut sdk = synthetic(Box::leak(Box::new(api)), 1);
        let mut old = Vec::new();
        for tag in 1..=8 {
            assert!(sdk.end_calls(tag));
            let end = HELD_ENDS.lock().unwrap().pop().unwrap();
            unsafe {
                (end.callback)(end.data as *mut c_void);
            }
            assert!(matches!(sdk.events.drain().pop().unwrap().event, Event::Ended(t) if t == tag));
            old.push(end); // SDK completion is not its userdata-free callback.
        }
        assert!(sdk.end_calls(9));
        assert!(sdk.end_calls(u64::MAX));
        assert!(!sdk.end_calls(10)); // Bounded rejection is explicit, never acknowledged.
        sdk.pump();
        assert!(HELD_ENDS.lock().unwrap().is_empty());
        assert!(sdk.events.drain().is_empty());
        for end in old {
            unsafe {
                (end.free)(end.data as *mut c_void);
            }
        }
        sdk.pump();
        let issued = std::mem::take(&mut *HELD_ENDS.lock().unwrap());
        assert_eq!(issued.len(), 2);
        for end in issued {
            unsafe {
                (end.callback)(end.data as *mut c_void);
                (end.free)(end.data as *mut c_void);
            }
        }
        let events = sdk.events.drain();
        assert!(events.iter().any(|e| matches!(e.event, Event::Ended(9))));
        assert!(events
            .iter()
            .any(|e| matches!(e.event, Event::Ended(u64::MAX))));
        assert!(!events.iter().any(|e| matches!(e.event, Event::Ended(10))));
    }
    const ACCEPT_SECRET: &[u8] = b"civup://match/synthetic-session";
    static ACCEPT_FREES: AtomicUsize = AtomicUsize::new(0);
    static ACCEPT_DROPS: AtomicUsize = AtomicUsize::new(0);
    static INVITE_DROPS: AtomicUsize = AtomicUsize::new(0);
    unsafe extern "C" fn accept_free(data: *mut c_void) {
        ACCEPT_FREES.fetch_add(1, Ordering::SeqCst);
        drop(Box::from_raw(std::ptr::slice_from_raw_parts_mut(
            data.cast::<u8>(),
            ACCEPT_SECRET.len(),
        )));
    }
    unsafe extern "C" fn accept_drop(_: *mut ResultHandle) {
        ACCEPT_DROPS.fetch_add(1, Ordering::SeqCst);
    }
    unsafe extern "C" fn invite_drop(_: *mut ActivityInvite) {
        INVITE_DROPS.fetch_add(1, Ordering::SeqCst);
    }
    unsafe extern "C" fn complete_accept(
        _: *mut Client,
        _: *mut ActivityInvite,
        callback: AcceptInviteCb,
        free: Free,
        data: *mut c_void,
    ) {
        let secret = Box::into_raw(ACCEPT_SECRET.to_vec().into_boxed_slice()).cast::<u8>();
        let mut result = ResultHandle::default();
        callback(
            &mut result,
            StringSpan {
                ptr: secret,
                size: ACCEPT_SECRET.len(),
            },
            data,
        );
        free(data);
    }
    #[test]
    fn real_accept_callback_retains_match_link_under_notification_flood_and_frees_payloads_once() {
        let mut api = Api::synthetic();
        api.Discord_Client_AcceptActivityInvite = complete_accept;
        api.Discord_ClientResult_Successful = successful;
        api.Discord_ClientResult_Drop = accept_drop;
        api.Discord_ActivityInvite_Drop = invite_drop;
        api.Discord_Free = accept_free;
        let mut sdk = synthetic(Box::leak(Box::new(api)), 1);
        for _ in 0..5000 {
            sdk.events.push(1, Event::Join(String::new()));
        }
        sdk.accept_invite(&InviteData {
            sender: 1,
            channel: 2,
            message: 3,
            application: 100,
            parent_application: 0,
            kind: 1,
            valid: true,
            party: String::new(),
            session: String::new(),
        });
        let events = sdk.events.drain();
        assert_eq!(events.len(), 4097);
        assert!(events.iter().any(|e| matches!(&e.event, Event::AcceptedInvite(secret) if secret.as_bytes() == ACCEPT_SECRET)));
        assert_eq!(ACCEPT_FREES.load(Ordering::SeqCst), 1);
        assert_eq!(ACCEPT_DROPS.load(Ordering::SeqCst), 1);
        assert_eq!(INVITE_DROPS.load(Ordering::SeqCst), 1);
        assert_eq!(
            sdk.events.allocated.load(Ordering::Acquire),
            sdk.events.freed.load(Ordering::Acquire)
        );
    }
    #[test]
    fn notification_flood_cannot_consume_auth_token_or_end_completion_slots() {
        let events = Events::default();
        for _ in 0..5000 {
            events.push(
                1,
                Event::Invite(InviteData {
                    sender: 1,
                    channel: 1,
                    message: 1,
                    application: 1,
                    parent_application: 1,
                    kind: 1,
                    valid: true,
                    party: String::new(),
                    session: String::new(),
                }),
            );
            events.push(1, Event::Join(String::new()));
            events.push(1, Event::Status(3));
            events.push(1, Event::CallChanged(1, 4));
        }
        events.push(
            1,
            Event::Authorized {
                ok: true,
                code: "code".into(),
                redirect: "redirect".into(),
                failure: None,
            },
        );
        events.push(1, Event::TokenUpdated(true));
        events.push(1, Event::Ended(77));
        let events = events.drain();
        assert!(events
            .iter()
            .any(|e| matches!(e.event, Event::Authorized { .. })));
        assert!(events
            .iter()
            .any(|e| matches!(e.event, Event::TokenUpdated(true))));
        assert!(events.iter().any(|e| matches!(e.event, Event::Ended(77))));
        assert_eq!(events.len(), 4099);
    }
    static HELD_PRESENCE: Mutex<Vec<(ResultCb, Free, usize)>> = Mutex::new(Vec::new());
    unsafe extern "C" fn hold_presence(
        _: *mut Client,
        _: *mut Activity,
        callback: ResultCb,
        free: Free,
        data: *mut c_void,
    ) {
        HELD_PRESENCE
            .lock()
            .unwrap()
            .push((callback, free, data as usize));
    }
    #[test]
    fn actual_presence_calls_stop_at_budget_and_flush_only_the_latest_after_delivery() {
        let mut api = Api::synthetic();
        api.Discord_Client_UpdateRichPresence = hold_presence;
        let mut sdk = synthetic(Box::leak(Box::new(api)), 1);
        for _ in 0..5000 {
            sdk.presence(Some(("a", "open", 1, 4, true)));
        }
        sdk.presence(Some(("b", "active", 2, 4, false)));
        assert_eq!(HELD_PRESENCE.lock().unwrap().len(), 96);
        assert_eq!(sdk.events.allocated.load(Ordering::Acquire), 96);
        assert_eq!(sdk.pending_presence.as_ref().unwrap().session, "b");
        let held = std::mem::take(&mut *HELD_PRESENCE.lock().unwrap());
        for (callback, free, data) in held {
            unsafe {
                callback(std::ptr::null_mut(), data as *mut c_void);
                free(data as *mut c_void);
            }
        }
        sdk.pump(); // Undrained completions still consume the entire budget.
        assert!(HELD_PRESENCE.lock().unwrap().is_empty());
        assert_eq!(sdk.events.drain().len(), 96);
        sdk.pump();
        assert_eq!(HELD_PRESENCE.lock().unwrap().len(), 1);
        assert!(sdk.pending_presence.is_none());
        for (_, free, data) in std::mem::take(&mut *HELD_PRESENCE.lock().unwrap()) {
            unsafe {
                free(data as *mut c_void);
            }
        }
    }
    #[test]
    fn delayed_completions_bound_presence_and_all_async_issuance_but_reserve_teardown() {
        let mut sdk = synthetic(Box::leak(Box::new(Api::synthetic())), 1);
        sdk.events.allocated.store(96, Ordering::Release);
        for _ in 0..5000 {
            sdk.presence(Some(("session-a", "open", 1, 4, true)));
        }
        sdk.presence(Some(("session-b", "active", 2, 4, false)));
        assert_eq!(sdk.pending_presence.as_ref().unwrap().session, "session-b");
        sdk.settings(&types::Settings::default());
        sdk.refresh_devices();
        sdk.friend_request("synthetic");
        sdk.send_invite(1);
        sdk.send_join_request(1);
        assert!(!sdk.relationship(1, "block"));
        assert!(!sdk.start_call(1, 1));
        assert_eq!(sdk.events.allocated.load(Ordering::Acquire), 96);
        for _ in 0..96 {
            sdk.events.push(1, Event::SocialResult(true));
        }
        assert_eq!(sdk.events.pending(), 192); // Completion can precede userdata free.
        sdk.end_calls(77);
        assert_eq!(sdk.events.allocated.load(Ordering::Acquire), 97);
        sdk.presence(None); // Safety clearing is synchronous, even at budget.
        assert!(sdk.pending_presence.is_none());
        sdk.events.drain();
        sdk.events.freed.store(97, Ordering::Release);
        sdk.events.push(1, Event::SocialResult(true));
        assert_eq!(sdk.events.pending(), 1); // Free is not completion delivery.
    }
    static RESULT_DROPS: AtomicUsize = AtomicUsize::new(0);
    static STRING_FREES: AtomicUsize = AtomicUsize::new(0);
    unsafe extern "C" fn successful(_: *mut ResultHandle) -> bool {
        true
    }
    unsafe extern "C" fn drop_result(_: *mut ResultHandle) {
        RESULT_DROPS.fetch_add(1, Ordering::SeqCst);
    }
    unsafe extern "C" fn free_string(_: *mut c_void) {
        STRING_FREES.fetch_add(1, Ordering::SeqCst);
    }
    #[test]
    fn callback_adopts_result_and_strings_but_context_only_free_callback_drops() {
        let mut api = Api::synthetic();
        api.Discord_ClientResult_Successful = successful;
        api.Discord_ClientResult_Drop = drop_result;
        api.Discord_Free = free_string;
        let api = Box::leak(Box::new(api));
        let events = Arc::<Events>::default();
        events.allocated.fetch_add(1, Ordering::Relaxed);
        let c = Box::into_raw(Box::new(Context {
            api,
            events: events.clone(),
            epoch: 7,
            tag: 0,
            teardown: false,
            device: None,
        }))
        .cast();
        let mut result = ResultHandle::default();
        let mut a = b"code".to_vec();
        let mut b = b"redirect".to_vec();
        unsafe {
            auth(
                &mut result,
                StringSpan {
                    ptr: a.as_mut_ptr(),
                    size: a.len(),
                },
                StringSpan {
                    ptr: b.as_mut_ptr(),
                    size: b.len(),
                },
                c,
            );
        }
        assert_eq!(RESULT_DROPS.load(Ordering::SeqCst), 1);
        assert_eq!(STRING_FREES.load(Ordering::SeqCst), 2);
        assert_eq!(events.freed.load(Ordering::SeqCst), 0);
        let e = events.drain().pop().unwrap();
        assert_eq!(e.epoch, 7);
        assert!(matches!(e.event, Event::Authorized { ok: true, .. }));
        unsafe {
            free_context(c);
        }
        assert_eq!(events.freed.load(Ordering::SeqCst), 1);
    }
    #[test]
    fn failed_authorization_keeps_only_numeric_sdk_error_metadata() {
        unsafe extern "C" fn error_type(_: *mut ResultHandle) -> i32 {
            2
        }
        unsafe extern "C" fn error_code(_: *mut ResultHandle) -> i32 {
            50001
        }
        unsafe extern "C" fn status(_: *mut ResultHandle) -> i32 {
            403
        }
        let mut api = Api::synthetic();
        api.Discord_ClientResult_Type = error_type;
        api.Discord_ClientResult_ErrorCode = error_code;
        api.Discord_ClientResult_Status = status;
        let sdk = synthetic(Box::leak(Box::new(api)), 7);
        let context = sdk.context(0);
        unsafe {
            auth(
                &mut ResultHandle::default(),
                StringSpan::default(),
                StringSpan::default(),
                context,
            );
            free_context(context);
        }
        let event = sdk.events.drain().pop().unwrap().event;
        assert!(matches!(
            event,
            Event::Authorized {
                ok: false,
                failure: Some(types::SdkError {
                    error_type: 2,
                    error_code: 50001,
                    status: 403
                }),
                ..
            }
        ));
        assert_eq!(sdk.events.freed.load(Ordering::SeqCst), 1);
    }
    #[test]
    fn event_overflow_fails_closed_instead_of_growing_memory() {
        let events = Events::default();
        for _ in 0..5000 {
            events.push(1, Event::Join(String::new()));
        }
        assert!(events.overflow.load(Ordering::Acquire));
        assert_eq!(events.drain().len(), 4096);
    }
    #[test]
    fn speaking_bursts_cannot_drop_an_end_calls_completion() {
        let events = Events::default();
        for user in 1..5000 {
            events.push(1, Event::Speaking(1, user, true));
        }
        events.push(1, Event::Ended(77));
        let drained = events.drain();
        assert!(drained.iter().any(|e| matches!(e.event, Event::Ended(77))));
        assert!(drained.len() <= 1025);
    }
    fn synthetic(api: &'static Api, epoch: u64) -> Sdk {
        Sdk {
            api,
            client: Box::default(),
            call: None,
            events: Arc::default(),
            epoch,
            application: 100,
            pending_presence: None,
            pending_settings: None,
            settings_serial: 0,
            device_batch: None,
            settings_result: None,
            settings_failure: None,
            settings_reported: None,
            pending_end: VecDeque::new(),
            pending_devices: false,
            _owner: PhantomData,
        }
    }
    unsafe extern "C" fn has_lobby(_: *mut Client, _: u64, _: *mut Lobby) -> bool {
        true
    }
    unsafe extern "C" fn has_info(_: *mut Lobby, _: *mut CallInfo) -> bool {
        true
    }
    #[test]
    fn unavailable_call_info_is_not_a_confirmed_empty_room() {
        let mut api = Api::synthetic();
        api.Discord_Client_GetLobbyHandle = has_lobby;
        let mut missing = synthetic(Box::leak(Box::new(api)), 1);
        assert!(missing.room_participants(100).is_none());
        let mut api = Api::synthetic();
        api.Discord_Client_GetLobbyHandle = has_lobby;
        api.Discord_LobbyHandle_GetCallInfoHandle = has_info;
        let mut observed = synthetic(Box::leak(Box::new(api)), 1);
        assert_eq!(observed.room_participants(100), Some(vec![]));
    }
    static PROFILE_DROPS: AtomicUsize = AtomicUsize::new(0);
    static PROFILE_FREES: AtomicUsize = AtomicUsize::new(0);
    unsafe extern "C" fn profile_user(_: *mut Client, _: u64, _: *mut User) -> bool {
        true
    }
    unsafe extern "C" fn profile_id(_: *mut User) -> u64 {
        100
    }
    unsafe extern "C" fn profile_name(_: *mut User, out: *mut StringSpan) {
        let name = b"Current Discord name";
        (*out).ptr = name.as_ptr().cast_mut();
        (*out).size = name.len();
    }
    unsafe extern "C" fn profile_drop(_: *mut User) {
        PROFILE_DROPS.fetch_add(1, Ordering::SeqCst);
    }
    unsafe extern "C" fn profile_free(_: *mut c_void) {
        PROFILE_FREES.fetch_add(1, Ordering::SeqCst);
    }
    #[test]
    fn live_names_require_the_exact_sdk_user_id_and_drop_owned_profile_data() {
        let mut api = Api::synthetic();
        api.Discord_Client_GetUser = profile_user;
        api.Discord_UserHandle_Id = profile_id;
        api.Discord_UserHandle_DisplayName = profile_name;
        api.Discord_UserHandle_Drop = profile_drop;
        api.Discord_Free = profile_free;
        let mut sdk = synthetic(Box::leak(Box::new(api)), 1);
        assert_eq!(
            sdk.user_profile(100).unwrap().display_name,
            "Current Discord name"
        );
        assert!(sdk.user_profile(101).is_none());
        assert_eq!(PROFILE_DROPS.load(Ordering::SeqCst), 2);
        assert_eq!(PROFILE_FREES.load(Ordering::SeqCst), 1);
    }
    struct PendingAuth {
        callback: AuthCb,
        free: Free,
        data: usize,
    }
    static PENDING_AUTH: Mutex<Option<PendingAuth>> = Mutex::new(None);
    unsafe extern "C" fn delayed_auth(
        _: *mut Client,
        _: *mut AuthArgs,
        callback: AuthCb,
        free: Free,
        data: *mut c_void,
    ) {
        *PENDING_AUTH.lock().unwrap() = Some(PendingAuth {
            callback,
            free,
            data: data as usize,
        });
    }
    #[test]
    fn late_authorization_context_survives_client_drop_and_keeps_its_old_epoch() {
        let mut api = Api::synthetic();
        api.Discord_Client_Authorize = delayed_auth;
        let mut sdk = synthetic(Box::leak(Box::new(api)), 17);
        let events = sdk.events.clone();
        sdk.authorize();
        drop(sdk);
        assert_eq!(events.allocated.load(Ordering::SeqCst), 1);
        assert_eq!(events.freed.load(Ordering::SeqCst), 0);
        let pending = PENDING_AUTH.lock().unwrap().take().unwrap();
        unsafe {
            (pending.callback)(
                &mut ResultHandle::default(),
                StringSpan::default(),
                StringSpan::default(),
                pending.data as *mut c_void,
            );
            (pending.free)(pending.data as *mut c_void);
        }
        let new_owner_epoch = 18;
        assert_eq!(
            events
                .drain()
                .into_iter()
                .filter(|e| e.epoch == new_owner_epoch)
                .count(),
            0
        );
        assert_eq!(events.freed.load(Ordering::SeqCst), 1);
    }
    static DEVICE_DROPS: AtomicUsize = AtomicUsize::new(0);
    static DEVICE_ARRAY_FREES: AtomicUsize = AtomicUsize::new(0);
    unsafe extern "C" fn drop_device(_: *mut AudioDevice) {
        DEVICE_DROPS.fetch_add(1, Ordering::SeqCst);
    }
    unsafe extern "C" fn free_devices(p: *mut c_void) {
        DEVICE_ARRAY_FREES.fetch_add(1, Ordering::SeqCst);
        drop(Box::from_raw(std::ptr::slice_from_raw_parts_mut(
            p.cast::<AudioDevice>(),
            300,
        )));
    }
    #[test]
    fn every_owned_device_is_dropped_even_when_display_list_is_bounded() {
        let mut api = Api::synthetic();
        api.Discord_AudioDevice_Drop = drop_device;
        api.Discord_Free = free_devices;
        let api = Box::leak(Box::new(api));
        let events = Arc::<Events>::default();
        let c = Context {
            api,
            events: events.clone(),
            epoch: 1,
            tag: 0,
            teardown: false,
            device: None,
        };
        let span: Box<[AudioDevice]> = (0..300).map(|_| AudioDevice::default()).collect();
        let p = Box::into_raw(span).cast::<AudioDevice>();
        unsafe {
            devices(&c, Span { ptr: p, size: 300 }, true);
        }
        assert_eq!(DEVICE_DROPS.load(Ordering::SeqCst), 300);
        assert_eq!(DEVICE_ARRAY_FREES.load(Ordering::SeqCst), 1);
        assert!(
            matches!(events.drain().pop().unwrap().event,Event::Devices(true,d) if d.len()==256)
        );
    }
    struct PendingEnd {
        callback: Done,
        free: Free,
        data: usize,
    }
    static PENDING_END: Mutex<Option<PendingEnd>> = Mutex::new(None);
    static CALL_DROPS: AtomicUsize = AtomicUsize::new(0);
    static SILENCED: AtomicUsize = AtomicUsize::new(0);
    unsafe extern "C" fn delayed_end(
        _: *mut Client,
        callback: Done,
        free: Free,
        data: *mut c_void,
    ) {
        *PENDING_END.lock().unwrap() = Some(PendingEnd {
            callback,
            free,
            data: data as usize,
        });
    }
    unsafe extern "C" fn calls(_: *mut Client, out: *mut Span<Call>) {
        (*out).ptr = Box::into_raw(Box::new(Call::default()));
        (*out).size = 1;
    }
    unsafe extern "C" fn call_free(p: *mut c_void) {
        drop(Box::from_raw(p.cast::<Call>()));
    }
    unsafe extern "C" fn call_drop(_: *mut Call) {
        CALL_DROPS.fetch_add(1, Ordering::SeqCst);
    }
    unsafe extern "C" fn mute(_: *mut Call, muted: bool) {
        if muted {
            SILENCED.fetch_add(1, Ordering::SeqCst);
        }
    }
    #[test]
    fn ending_silences_and_drops_handles_before_delayed_completion() {
        let mut api = Api::synthetic();
        api.Discord_Client_EndCalls = delayed_end;
        api.Discord_Client_GetCalls = calls;
        api.Discord_Call_Drop = call_drop;
        api.Discord_Free = call_free;
        api.Discord_Call_SetSelfMute = mute;
        let mut sdk = synthetic(Box::leak(Box::new(api)), 1);
        sdk.call = Some((500, Box::default()));
        sdk.end_calls(41);
        assert!(sdk.call.is_none());
        assert_eq!(SILENCED.load(Ordering::SeqCst), 1);
        assert_eq!(CALL_DROPS.load(Ordering::SeqCst), 2);
        assert!(sdk.events.drain().is_empty());
        let pending = PENDING_END.lock().unwrap().take().unwrap();
        unsafe {
            (pending.callback)(pending.data as *mut c_void);
            (pending.free)(pending.data as *mut c_void);
        }
        assert!(matches!(
            sdk.events.drain().pop().unwrap().event,
            Event::Ended(41)
        ));
        assert_eq!(
            sdk.events.allocated.load(Ordering::SeqCst),
            sdk.events.freed.load(Ordering::SeqCst)
        );
    }
}
