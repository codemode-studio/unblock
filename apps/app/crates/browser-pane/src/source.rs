//! The one engine release this build runs: its version, and for each platform the two archives
//! that make it up. An archive installs only when its SHA-256 is the one written here.

pub(crate) use net_trust::sidecar::SidecarTrust as Trust;

use crate::installer::{Fault, TRUST_MARKER, Version};

const FILES: &str = "https://anoma.ly/release/opencode-rune/files";
const CEF: [u32; 3] = [158, 0, 7];

/// One archive: its name, its size and its SHA-256.
struct Pin(&'static str, u64, &'static str);

/// Chromium, then the engine around it.
const PINS: Option<[Pin; 2]> = if cfg!(all(target_os = "linux", target_arch = "x86_64")) {
    Some([
        Pin(
            "OpenCode-Browser-CEF-158.0.7-linux-x64.tar.zst",
            137_015_833,
            "ee19d19d4f5c6d23def5fd7f10172f4717e8cbbd84196ebdc5eaba1ddf1af5b1",
        ),
        Pin(
            "OpenCode-Browser-Engine-Wrapper-158.0.7.58-linux-x64.tar.zst",
            1_870_220,
            "ca2183e9e33ddc405e2bc264cf016e6b5127952b1dc95183794fcd839646d0db",
        ),
    ])
} else if cfg!(all(target_os = "linux", target_arch = "aarch64")) {
    Some([
        Pin(
            "OpenCode-Browser-CEF-158.0.7-linux-arm64.tar.zst",
            132_534_741,
            "4e4bdf2fa19e9fc36b9569e9fcd842326b2c6ddf50854e177fd97357423fc9ea",
        ),
        Pin(
            "OpenCode-Browser-Engine-Wrapper-158.0.7.58-linux-arm64.tar.zst",
            1_655_598,
            "f5a614aceb9f6147ae124014a1c2a35b0c5c37c9469aef7205af2ff37479b244",
        ),
    ])
} else if cfg!(all(target_os = "macos", target_arch = "aarch64")) {
    Some([
        Pin(
            "OpenCode-Browser-CEF-158.0.7-macos-arm64.zip",
            133_870_091,
            "27f98d3b7e97777bc53f18595ef1500847b01475c7d632ac4f67a316eb057e21",
        ),
        Pin(
            "OpenCode-Browser-Engine-Wrapper-158.0.7.58-macos-arm64.zip",
            3_062_960,
            "8273e3186d208477a9ee8b18d0c700fdd60ec699db468260ca85fd29b91ad8e7",
        ),
    ])
} else if cfg!(all(target_os = "macos", target_arch = "x86_64")) {
    Some([
        Pin(
            "OpenCode-Browser-CEF-158.0.7-macos-x64.zip",
            152_843_828,
            "8bcc5472ef0a06e23da1511d7e32463fae8e4e3d06e3c933e4b57d1d25d9f0e5",
        ),
        Pin(
            "OpenCode-Browser-Engine-Wrapper-158.0.7.58-macos-x64.zip",
            3_273_747,
            "5ace1ab7964938dc44510f49a748557b8ae76df14a0a655d8b981283e115da89",
        ),
    ])
} else {
    None
};

/// One downloadable archive.
#[derive(Clone, Debug)]
pub(crate) struct Artifact {
    pub url: String,
    pub size: u64,
    pub sha256: String,
    pub trust: Trust,
}

impl Pin {
    fn trust(&self) -> Trust {
        Trust::Sha256(vec![self.2.to_owned()])
    }

    fn artifact(&self) -> Artifact {
        let Self(name, size, sha256) = self;
        Artifact {
            url: format!("{FILES}/{sha256}/{name}"),
            size: *size,
            sha256: (*sha256).to_owned(),
            trust: self.trust(),
        }
    }
}

/// Only [`Payload::Split`] is made here. The installer also reads the single archive.
#[derive(Clone, Debug)]
pub(crate) enum Payload {
    #[allow(dead_code)]
    Combined(Artifact),
    Split {
        cef: Artifact,
        wrapper: Artifact,
        fallback: Option<Artifact>,
    },
}

#[derive(Clone, Debug)]
pub(crate) struct Release {
    pub version: Version,
    pub payload: Payload,
}

pub(crate) fn configured() -> bool {
    PINS.is_some()
}

pub(crate) fn local() -> bool {
    false
}

pub(crate) fn has_trust() -> bool {
    configured()
}

pub(crate) fn latest() -> Result<Release, Fault> {
    let [cef, wrapper] = PINS.ok_or(Fault::NotPublished)?;
    Ok(Release {
        version: Version {
            cef: CEF,
            revision: crate::installer::ENGINE_REVISION,
        },
        payload: Payload::Split {
            cef: cef.artifact(),
            wrapper: wrapper.artifact(),
            fallback: None,
        },
    })
}

#[cfg(target_os = "macos")]
pub(crate) fn current_trust() -> Option<Trust> {
    PINS.map(|[_, wrapper]| wrapper.trust())
}

/// Whether the engine installed in `version_dir` came from this build's archive.
pub(crate) fn accepts_install(version_dir: &std::path::Path) -> bool {
    PINS.is_some_and(|[_, wrapper]| wrapper.trust().accepts_dir(version_dir, TRUST_MARKER))
}

pub(crate) fn accepts_cef_install(cef_dir: &std::path::Path) -> bool {
    PINS.is_some_and(|[cef, _]| cef.trust().accepts_dir(cef_dir, TRUST_MARKER))
}
