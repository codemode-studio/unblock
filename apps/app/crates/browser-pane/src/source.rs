//! The one engine release this build runs: its version, and for each platform the archives that make
//! it up. An archive installs only when its SHA-256 is the one written here.

pub(crate) use net_trust::sidecar::SidecarTrust as Trust;

use crate::installer::{Fault, TRUST_MARKER, Version};

/// `scripts/engine/` builds these and `.github/workflows/engine.yml` publishes them.
const FILES: &str =
    "https://github.com/codemode-studio/unblock/releases/download/browser-engine-158.0.7.59";
const CEF: [u32; 3] = [158, 0, 7];

/// One archive: its name, its size and its SHA-256.
struct Pin(&'static str, u64, &'static str);

/// Chromium and the engine around it, or on macOS one app that holds both: it runs an app only when
/// the signature covers all of it.
const PINS: &[Pin] = if cfg!(all(target_os = "linux", target_arch = "x86_64")) {
    &[
        Pin(
            "Unblock-Browser-CEF-158.0.7-linux-x64.tar.zst",
            137_015_820,
            "4e2e125896ac4f0efe5e1a38c5b788524cad2b49d7fbab3b65bf683ecc6db0bf",
        ),
        Pin(
            "Unblock-Browser-Engine-Wrapper-158.0.7.59-linux-x64.tar.zst",
            1_870_479,
            "9af7506e2a9f83e41fbdd4e9307fa0c0dd05e5db96b709086a54d020c16968e9",
        ),
    ]
} else if cfg!(all(target_os = "linux", target_arch = "aarch64")) {
    &[
        Pin(
            "Unblock-Browser-CEF-158.0.7-linux-arm64.tar.zst",
            132_534_739,
            "d6bc0287a97ce7e9d7e29dcbc4016884bfbf68e2a48078a31929781086a29b85",
        ),
        Pin(
            "Unblock-Browser-Engine-Wrapper-158.0.7.59-linux-arm64.tar.zst",
            1_656_498,
            "0e13bfda395da897c755896005e4cad59ae1c0d7fd187e0189fcd50734332a7d",
        ),
    ]
} else if cfg!(all(target_os = "macos", target_arch = "aarch64")) {
    &[Pin(
        "Unblock-Browser-Engine-158.0.7.59-macos-arm64.zip",
        136_936_322,
        "b2aba7288040c0eb5dbb8b9e0577fecee6fbf0451efbcecca7ab151181b9f029",
    )]
} else {
    &[]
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
            url: format!("{FILES}/{name}"),
            size: *size,
            sha256: (*sha256).to_owned(),
            trust: self.trust(),
        }
    }
}

#[derive(Clone, Debug)]
pub(crate) enum Payload {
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
    !PINS.is_empty()
}

pub(crate) fn local() -> bool {
    false
}

pub(crate) fn has_trust() -> bool {
    configured()
}

pub(crate) fn latest() -> Result<Release, Fault> {
    let payload = match PINS {
        [engine] => Payload::Combined(engine.artifact()),
        [cef, wrapper] => Payload::Split {
            cef: cef.artifact(),
            wrapper: wrapper.artifact(),
            fallback: None,
        },
        _ => return Err(Fault::NotPublished),
    };
    Ok(Release {
        version: Version {
            cef: CEF,
            revision: crate::installer::ENGINE_REVISION,
        },
        payload,
    })
}

#[cfg(target_os = "macos")]
pub(crate) fn current_trust() -> Option<Trust> {
    PINS.last().map(Pin::trust)
}

/// Whether the engine installed in `version_dir` came from this build's archive.
pub(crate) fn accepts_install(version_dir: &std::path::Path) -> bool {
    PINS.last()
        .is_some_and(|engine| engine.trust().accepts_dir(version_dir, TRUST_MARKER))
}

pub(crate) fn accepts_cef_install(cef_dir: &std::path::Path) -> bool {
    matches!(PINS, [cef, _] if cef.trust().accepts_dir(cef_dir, TRUST_MARKER))
}
