//! Curated Social SDK 1.10 C ABI. No generated/vendor headers or import library.
//! Each single-pointer layout below was checked against cdiscord.h; Call alone
//! contains three pointers. Enums are 32-bit C integers, strings are UTF-8 spans.
#![allow(non_snake_case)]
use std::{ffi::c_void, ptr};

#[repr(C)]
pub struct Handle {
    pub opaque: *mut c_void,
}
impl Default for Handle {
    fn default() -> Self {
        Self {
            opaque: ptr::null_mut(),
        }
    }
}
// The selected wrappers all have exactly the same documented one-pointer ABI.
// Ownership is determined by each function/callback, never by the Rust alias.
pub type Client = Handle;
pub type User = Handle;
pub type ResultHandle = Handle;
pub type Lobby = Handle;
pub type CallInfo = Handle;
pub type VoiceState = Handle;
pub type AudioDevice = Handle;
pub type Relationship = Handle;
pub type AuthArgs = Handle;
pub type Verifier = Handle;
pub type Challenge = Handle;
pub type Activity = Handle;
pub type Party = Handle;
pub type Secrets = Handle;
pub type ActivityInvite = Handle;
#[repr(C)]
#[derive(Default)]
pub struct Call {
    pub opaque: [*mut c_void; 3],
}
#[repr(C)]
#[derive(Default)]
pub struct StringSpan {
    pub ptr: *mut u8,
    pub size: usize,
}
impl StringSpan {
    pub fn input(s: &str) -> Self {
        Self {
            ptr: s.as_ptr().cast_mut(),
            size: s.len(),
        }
    }
}
#[repr(C)]
pub struct Span<T> {
    pub ptr: *mut T,
    pub size: usize,
}
impl<T> Default for Span<T> {
    fn default() -> Self {
        Self {
            ptr: ptr::null_mut(),
            size: 0,
        }
    }
}
pub type Free = unsafe extern "C" fn(*mut c_void);
pub type Done = unsafe extern "C" fn(*mut c_void);
pub type ResultCb = unsafe extern "C" fn(*mut ResultHandle, *mut c_void);
pub type StatusCb = unsafe extern "C" fn(i32, i32, i32, *mut c_void);
pub type IdCb = unsafe extern "C" fn(u64, *mut c_void);
pub type RelationCb = unsafe extern "C" fn(u64, bool, *mut c_void);
pub type VoiceCb = unsafe extern "C" fn(u64, u64, bool, *mut c_void);
pub type BoolCb = unsafe extern "C" fn(bool, *mut c_void);
pub type AuthCb = unsafe extern "C" fn(*mut ResultHandle, StringSpan, StringSpan, *mut c_void);
pub type DevicesCb = unsafe extern "C" fn(Span<AudioDevice>, *mut c_void);
pub type DeviceChangeCb = unsafe extern "C" fn(Span<AudioDevice>, Span<AudioDevice>, *mut c_void);
pub type InviteCb = unsafe extern "C" fn(*mut ActivityInvite, *mut c_void);
pub type JoinCb = unsafe extern "C" fn(StringSpan, *mut c_void);
pub type AcceptInviteCb = unsafe extern "C" fn(*mut ResultHandle, StringSpan, *mut c_void);

macro_rules! api {
    ($($(#[$meta:meta])* $name:ident($($arg:ty),*) $(-> $ret:ty)?;)*) => {
        pub struct Api { $($(#[$meta])* pub $name: unsafe extern "C" fn($($arg),*) $(-> $ret)?,)* }
        impl Api {
            #[cfg(test)]
            pub fn synthetic() -> Self {
                $(unsafe extern "C" fn $name($(_: $arg),*) $(-> $ret)? { Default::default() })*
                Self { $($name,)* }
            }
            #[cfg(any(test,all(windows, feature="discord-social", target_arch="x86_64")))]
            unsafe fn from_resolver(mut resolve: impl FnMut(&'static [u8]) -> Option<unsafe extern "system" fn() -> isize>) -> Result<Self, &'static str> {
                Ok(Self { $($name: {
                    let address = resolve(concat!(stringify!($name), "\0").as_bytes());
                    let function = address.ok_or("sdk_incompatible")?;
                    std::mem::transmute::<unsafe extern "system" fn() -> isize, unsafe extern "C" fn($($arg),*) $(-> $ret)?>(function)
                },)* })
            }
        }
    }
}
api! {
    Discord_Free(*mut c_void);
    Discord_RunCallbacks();
    #[cfg_attr(not(all(windows, feature="discord-social", target_arch="x86_64")), allow(dead_code))]
    Discord_Client_GetVersionMajor() -> i32;
    #[cfg_attr(not(all(windows, feature="discord-social", target_arch="x86_64")), allow(dead_code))]
    Discord_Client_GetVersionMinor() -> i32;
    #[cfg_attr(not(all(windows, feature="discord-social", target_arch="x86_64")), allow(dead_code))]
    Discord_Client_GetVersionPatch() -> i32;
    Discord_Client_Init(*mut Client);
    Discord_Client_Drop(*mut Client);
    Discord_Client_SetApplicationId(*mut Client,u64);
    Discord_Client_SetHttpRequestTimeout(*mut Client,i32);
    Discord_Client_SetStatusChangedCallback(*mut Client,StatusCb,Free,*mut c_void);
    Discord_Client_SetTokenExpirationCallback(*mut Client,Done,Free,*mut c_void);
    Discord_Client_CreateAuthorizationCodeVerifier(*mut Client,*mut Verifier);
    Discord_AuthorizationCodeVerifier_Verifier(*mut Verifier,*mut StringSpan);
    Discord_AuthorizationCodeVerifier_Challenge(*mut Verifier,*mut Challenge);
    Discord_AuthorizationCodeVerifier_Drop(*mut Verifier);
    Discord_AuthorizationCodeChallenge_Drop(*mut Challenge);
    Discord_AuthorizationArgs_Init(*mut AuthArgs);
    Discord_AuthorizationArgs_SetClientId(*mut AuthArgs,u64);
    Discord_AuthorizationArgs_SetScopes(*mut AuthArgs,StringSpan);
    Discord_AuthorizationArgs_SetCodeChallenge(*mut AuthArgs,*mut Challenge);
    Discord_AuthorizationArgs_Drop(*mut AuthArgs);
    Discord_Client_Authorize(*mut Client,*mut AuthArgs,AuthCb,Free,*mut c_void);
    Discord_Client_AbortAuthorize(*mut Client);
    Discord_Client_UpdateToken(*mut Client,i32,StringSpan,ResultCb,Free,*mut c_void);
    Discord_Client_Connect(*mut Client);
    Discord_Client_Disconnect(*mut Client);
    Discord_Client_GetStatus(*mut Client) -> i32;
    Discord_Client_SetSelfMuteAll(*mut Client,bool);
    Discord_Client_SetSelfDeafAll(*mut Client,bool);
    Discord_Client_GetCurrentUserV2(*mut Client,*mut User) -> bool;
    Discord_Client_GetUser(*mut Client,u64,*mut User) -> bool;
    Discord_UserHandle_Id(*mut User) -> u64;
    Discord_UserHandle_Drop(*mut User);
    Discord_ClientResult_Successful(*mut ResultHandle) -> bool;
    Discord_ClientResult_Type(*mut ResultHandle) -> i32;
    Discord_ClientResult_ErrorCode(*mut ResultHandle) -> i32;
    Discord_ClientResult_Status(*mut ResultHandle) -> i32;
    Discord_ClientResult_Drop(*mut ResultHandle);
    Discord_Client_StartCall(*mut Client,u64,*mut Call) -> bool;
    Discord_Client_GetCall(*mut Client,u64,*mut Call) -> bool;
    Discord_Client_GetCalls(*mut Client,*mut Span<Call>);
    Discord_Client_EndCalls(*mut Client,Done,Free,*mut c_void);
    Discord_Call_Drop(*mut Call);
    Discord_Call_GetStatus(*mut Call) -> i32;
    Discord_Call_GetSelfMute(*mut Call) -> bool;
    Discord_Call_GetSelfDeaf(*mut Call) -> bool;
    Discord_Call_GetParticipants(*mut Call,*mut Span<u64>);
    Discord_Call_GetVoiceStateHandle(*mut Call,u64,*mut VoiceState) -> bool;
    Discord_Call_SetSelfMute(*mut Call,bool);
    Discord_Call_SetSelfDeaf(*mut Call,bool);
    Discord_Call_SetLocalMute(*mut Call,u64,bool);
    Discord_Call_SetParticipantVolume(*mut Call,u64,f32);
    Discord_Call_SetAudioMode(*mut Call,i32);
    Discord_Call_SetPTTActive(*mut Call,bool);
    Discord_Call_SetPTTReleaseDelay(*mut Call,u32);
    Discord_Call_SetVADThreshold(*mut Call,bool,f32);
    Discord_Call_SetStatusChangedCallback(*mut Call,StatusCb,Free,*mut c_void);
    Discord_Call_SetParticipantChangedCallback(*mut Call,RelationCb,Free,*mut c_void);
    Discord_Call_SetOnVoiceStateChangedCallback(*mut Call,IdCb,Free,*mut c_void);
    Discord_Call_SetSpeakingStatusChangedCallback(*mut Call,RelationCb,Free,*mut c_void);
    Discord_Client_GetLobbyHandle(*mut Client,u64,*mut Lobby) -> bool;
    Discord_LobbyHandle_Drop(*mut Lobby);
    Discord_LobbyHandle_GetCallInfoHandle(*mut Lobby,*mut CallInfo) -> bool;
    Discord_CallInfoHandle_Drop(*mut CallInfo);
    Discord_CallInfoHandle_GetParticipants(*mut CallInfo,*mut Span<u64>);
    Discord_VoiceStateHandle_SelfMute(*mut VoiceState) -> bool;
    Discord_VoiceStateHandle_SelfDeaf(*mut VoiceState) -> bool;
    Discord_VoiceStateHandle_Drop(*mut VoiceState);
    Discord_Client_SetVoiceParticipantChangedCallback(*mut Client,VoiceCb,Free,*mut c_void);
    Discord_Client_SetLobbyCreatedCallback(*mut Client,IdCb,Free,*mut c_void);
    Discord_Client_SetLobbyDeletedCallback(*mut Client,IdCb,Free,*mut c_void);
    Discord_Client_SetLobbyUpdatedCallback(*mut Client,IdCb,Free,*mut c_void);
    Discord_Client_GetInputDevices(*mut Client,DevicesCb,Free,*mut c_void);
    Discord_Client_GetOutputDevices(*mut Client,DevicesCb,Free,*mut c_void);
    Discord_Client_SetDeviceChangeCallback(*mut Client,DeviceChangeCb,Free,*mut c_void);
    Discord_Client_SetInputDevice(*mut Client,StringSpan,ResultCb,Free,*mut c_void);
    Discord_Client_SetOutputDevice(*mut Client,StringSpan,ResultCb,Free,*mut c_void);
    Discord_Client_GetDefaultAudioDeviceId(*mut StringSpan);
    Discord_AudioDevice_Id(*mut AudioDevice,*mut StringSpan);
    Discord_AudioDevice_Name(*mut AudioDevice,*mut StringSpan);
    Discord_AudioDevice_Drop(*mut AudioDevice);
    Discord_Client_SetInputVolume(*mut Client,f32);
    Discord_Client_SetOutputVolume(*mut Client,f32);
    Discord_Client_SetNoiseSuppression(*mut Client,bool);
    Discord_Client_SetNoiseCancellation(*mut Client,bool);
    Discord_Client_SetEchoCancellation(*mut Client,bool);
    Discord_Client_SetAutomaticGainControl(*mut Client,bool);
    Discord_Client_SetNoAudioInputCallback(*mut Client,BoolCb,Free,*mut c_void);
    Discord_Client_GetRelationships(*mut Client,*mut Span<Relationship>);
    Discord_RelationshipHandle_DiscordRelationshipType(*mut Relationship) -> i32;
    Discord_RelationshipHandle_Id(*mut Relationship) -> u64;
    Discord_RelationshipHandle_Drop(*mut Relationship);
    Discord_RelationshipHandle_User(*mut Relationship,*mut User) -> bool;
    Discord_UserHandle_DisplayName(*mut User,*mut StringSpan);
    Discord_UserHandle_Username(*mut User,*mut StringSpan);
    Discord_UserHandle_AvatarUrl(*mut User,i32,i32,*mut StringSpan);
    Discord_UserHandle_Status(*mut User) -> i32;
    Discord_UserHandle_GameActivity(*mut User,*mut Activity) -> bool;
    Discord_Client_SetRelationshipCreatedCallback(*mut Client,RelationCb,Free,*mut c_void);
    Discord_Client_SetRelationshipDeletedCallback(*mut Client,RelationCb,Free,*mut c_void);
    Discord_Client_SetRelationshipGroupsUpdatedCallback(*mut Client,IdCb,Free,*mut c_void);
    Discord_Client_SetUserUpdatedCallback(*mut Client,IdCb,Free,*mut c_void);
    Discord_Client_AcceptDiscordFriendRequest(*mut Client,u64,ResultCb,Free,*mut c_void);
    Discord_Client_RejectDiscordFriendRequest(*mut Client,u64,ResultCb,Free,*mut c_void);
    Discord_Client_CancelDiscordFriendRequest(*mut Client,u64,ResultCb,Free,*mut c_void);
    Discord_Client_BlockUser(*mut Client,u64,ResultCb,Free,*mut c_void);
    Discord_Client_UnblockUser(*mut Client,u64,ResultCb,Free,*mut c_void);
    Discord_Client_RemoveDiscordAndGameFriend(*mut Client,u64,ResultCb,Free,*mut c_void);
    Discord_Client_SendDiscordFriendRequest(*mut Client,StringSpan,ResultCb,Free,*mut c_void);
    Discord_Client_ClearRichPresence(*mut Client);
    Discord_Client_UpdateRichPresence(*mut Client,*mut Activity,ResultCb,Free,*mut c_void);
    Discord_Activity_Init(*mut Activity);
    Discord_Activity_Drop(*mut Activity);
    Discord_Activity_SetType(*mut Activity,i32);
    Discord_Activity_SetState(*mut Activity,*mut StringSpan);
    Discord_Activity_SetDetails(*mut Activity,*mut StringSpan);
    Discord_Activity_SetParty(*mut Activity,*mut Party);
    Discord_Activity_SetSecrets(*mut Activity,*mut Secrets);
    Discord_Activity_SetSupportedPlatforms(*mut Activity,i32);
    Discord_ActivityParty_Init(*mut Party);
    Discord_ActivityParty_Drop(*mut Party);
    Discord_ActivityParty_SetId(*mut Party,StringSpan);
    Discord_ActivityParty_SetCurrentSize(*mut Party,i32);
    Discord_ActivityParty_SetMaxSize(*mut Party,i32);
    Discord_ActivitySecrets_Init(*mut Secrets);
    Discord_ActivitySecrets_Drop(*mut Secrets);
    Discord_ActivitySecrets_SetJoin(*mut Secrets,StringSpan);
    Discord_Client_RegisterLaunchCommand(*mut Client,u64,StringSpan) -> bool;
    Discord_Client_SendActivityInvite(*mut Client,u64,StringSpan,ResultCb,Free,*mut c_void);
    Discord_Client_SendActivityJoinRequest(*mut Client,u64,ResultCb,Free,*mut c_void);
    Discord_Client_SendActivityJoinRequestReply(*mut Client,*mut ActivityInvite,ResultCb,Free,*mut c_void);
    Discord_Client_AcceptActivityInvite(*mut Client,*mut ActivityInvite,AcceptInviteCb,Free,*mut c_void);
    Discord_Client_SetActivityInviteCreatedCallback(*mut Client,InviteCb,Free,*mut c_void);
    Discord_Client_SetActivityInviteUpdatedCallback(*mut Client,InviteCb,Free,*mut c_void);
    Discord_Client_SetActivityJoinCallback(*mut Client,JoinCb,Free,*mut c_void);
    Discord_ActivityInvite_Init(*mut ActivityInvite);
    Discord_ActivityInvite_Drop(*mut ActivityInvite);
    Discord_ActivityInvite_SenderId(*mut ActivityInvite) -> u64;
    Discord_ActivityInvite_ChannelId(*mut ActivityInvite) -> u64;
    Discord_ActivityInvite_MessageId(*mut ActivityInvite) -> u64;
    Discord_ActivityInvite_ApplicationId(*mut ActivityInvite) -> u64;
    Discord_ActivityInvite_ParentApplicationId(*mut ActivityInvite) -> u64;
    Discord_ActivityInvite_Type(*mut ActivityInvite) -> i32;
    Discord_ActivityInvite_IsValid(*mut ActivityInvite) -> bool;
    Discord_ActivityInvite_PartyId(*mut ActivityInvite,*mut StringSpan);
    Discord_ActivityInvite_SessionId(*mut ActivityInvite,*mut StringSpan);
    Discord_ActivityInvite_SetSenderId(*mut ActivityInvite,u64);
    Discord_ActivityInvite_SetChannelId(*mut ActivityInvite,u64);
    Discord_ActivityInvite_SetMessageId(*mut ActivityInvite,u64);
    Discord_ActivityInvite_SetApplicationId(*mut ActivityInvite,u64);
    Discord_ActivityInvite_SetParentApplicationId(*mut ActivityInvite,u64);
    Discord_ActivityInvite_SetType(*mut ActivityInvite,i32);
    Discord_ActivityInvite_SetIsValid(*mut ActivityInvite,bool);
    Discord_ActivityInvite_SetPartyId(*mut ActivityInvite,StringSpan);
    Discord_ActivityInvite_SetSessionId(*mut ActivityInvite,StringSpan);
}

#[cfg(all(windows, feature = "discord-social", target_arch = "x86_64"))]
pub fn load() -> Result<&'static Api, &'static str> {
    use std::{os::windows::ffi::OsStrExt, sync::OnceLock};
    use windows_sys::Win32::System::LibraryLoader::{
        LoadLibraryExW, LOAD_LIBRARY_SEARCH_DLL_LOAD_DIR, LOAD_LIBRARY_SEARCH_SYSTEM32,
    };
    static API: OnceLock<Result<&'static Api, &'static str>> = OnceLock::new();
    *API.get_or_init(|| {
        let exe = std::env::current_exe().map_err(|_| "sdk_missing")?;
        let parent = exe
            .parent()
            .ok_or("sdk_missing")?
            .canonicalize()
            .map_err(|_| "sdk_missing")?;
        let path = parent.join("discord_partner_sdk.dll");
        if !path.is_file() {
            return Err("sdk_missing");
        }
        if std::fs::metadata(&path).map_err(|_| "sdk_missing")?.len() > 16 * 1024 * 1024 {
            return Err("sdk_incompatible");
        }
        let bytes = std::fs::read(&path).map_err(|_| "sdk_missing")?;
        validate_runtime(&bytes)?;
        if path.canonicalize().map_err(|_| "sdk_missing")?.parent() != Some(parent.as_path()) {
            return Err("sdk_incompatible");
        }
        let wide: Vec<u16> = path.as_os_str().encode_wide().chain(Some(0)).collect();
        // Never CWD/PATH. Keep the module mapped for the rest of this process,
        // including partial export/version failure and optional disconnect.
        let module = unsafe {
            LoadLibraryExW(
                wide.as_ptr(),
                ptr::null_mut(),
                LOAD_LIBRARY_SEARCH_DLL_LOAD_DIR | LOAD_LIBRARY_SEARCH_SYSTEM32,
            )
        };
        if module.is_null() {
            return Err("sdk_missing");
        }
        let api = unsafe {
            Api::from_resolver(|name| {
                windows_sys::Win32::System::LibraryLoader::GetProcAddress(module, name.as_ptr())
            })?
        };
        if unsafe {
            (api.Discord_Client_GetVersionMajor)() != 1
                || (api.Discord_Client_GetVersionMinor)() != 10
                || (api.Discord_Client_GetVersionPatch)() != 19337
        } {
            return Err("sdk_incompatible");
        }
        Ok(Box::leak(Box::new(api)))
    })
}
#[cfg(any(test, all(windows, feature = "discord-social", target_arch = "x86_64")))]
pub fn validate_pe(bytes: &[u8]) -> Result<(), &'static str> {
    let invalid = || "sdk_incompatible";
    if bytes.get(..2) != Some(b"MZ") {
        return Err(invalid());
    }
    let offset = u32::from_le_bytes(
        bytes
            .get(0x3c..0x40)
            .ok_or_else(invalid)?
            .try_into()
            .map_err(|_| invalid())?,
    ) as usize;
    let header = bytes
        .get(offset..offset.checked_add(26).ok_or_else(invalid)?)
        .ok_or_else(invalid)?;
    if offset < 64
        || header.get(..4) != Some(b"PE\0\0")
        || u16::from_le_bytes([header[4], header[5]]) != 0x8664
        || u16::from_le_bytes([header[24], header[25]]) != 0x20b
        || u16::from_le_bytes([header[22], header[23]]) & 0x2000 == 0
    {
        return Err(invalid());
    }
    Ok(())
}
#[cfg(any(test, all(windows, feature = "discord-social", target_arch = "x86_64")))]
pub fn validate_runtime(bytes: &[u8]) -> Result<(), &'static str> {
    use sha2::{Digest, Sha256};
    validate_pe(bytes)?;
    let expected = [
        0xf9, 0x95, 0x34, 0x95, 0xb0, 0xd6, 0x26, 0x3c, 0xc0, 0xb9, 0x26, 0xe7, 0x0f, 0x00, 0xad,
        0xc2, 0xe3, 0xdd, 0xa4, 0x78, 0xe2, 0x16, 0xac, 0x6c, 0x8b, 0x36, 0xba, 0x23, 0x84, 0x0a,
        0xb8, 0xee,
    ];
    if Sha256::digest(bytes).as_slice() != expected {
        return Err("sdk_incompatible");
    }
    Ok(())
}
#[cfg(not(all(windows, feature = "discord-social", target_arch = "x86_64")))]
pub fn load() -> Result<&'static Api, &'static str> {
    Err("sdk_missing")
}

#[cfg(test)]
mod tests {
    use super::*;
    #[cfg(not(all(windows, feature = "discord-social", target_arch = "x86_64")))]
    #[test]
    fn default_build_is_absence_safe_without_loading_a_library() {
        assert!(matches!(load(), Err("sdk_missing")));
    }
    #[test]
    fn curated_layouts_match_x64_c_abi() {
        assert_eq!(std::mem::size_of::<Handle>(), std::mem::size_of::<usize>());
        assert_eq!(
            std::mem::size_of::<Call>(),
            3 * std::mem::size_of::<usize>()
        );
        assert_eq!(
            std::mem::size_of::<StringSpan>(),
            2 * std::mem::size_of::<usize>()
        );
        assert_eq!(std::mem::align_of::<Call>(), std::mem::align_of::<usize>());
        assert_eq!(std::mem::size_of::<bool>(), 1);
    }
    #[test]
    fn absent_exports_fail_before_client_initialization() {
        let mut lookups = 0;
        let result = unsafe {
            Api::from_resolver(|_| {
                lookups += 1;
                None
            })
        };
        assert!(matches!(result, Err("sdk_incompatible")));
        assert_eq!(lookups, 1);
    }
    #[test]
    fn malformed_and_wrong_architecture_libraries_are_rejected_without_loading() {
        assert!(validate_pe(&[]).is_err());
        let mut bytes = vec![0u8; 128];
        bytes[..2].copy_from_slice(b"MZ");
        bytes[0x3c..0x40].copy_from_slice(&64u32.to_le_bytes());
        bytes[64..68].copy_from_slice(b"PE\0\0");
        bytes[68..70].copy_from_slice(&0x8664u16.to_le_bytes());
        bytes[86..88].copy_from_slice(&0x2000u16.to_le_bytes());
        bytes[88..90].copy_from_slice(&0x20bu16.to_le_bytes());
        assert!(validate_pe(&bytes).is_ok());
        assert!(validate_runtime(&bytes).is_err());
        bytes[68..70].copy_from_slice(&0xaa64u16.to_le_bytes());
        assert!(validate_pe(&bytes).is_err());
    }
}
