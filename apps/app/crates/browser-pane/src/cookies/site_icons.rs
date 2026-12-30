//! The icons another browser keeps for the sites it visited, and the browser's own.

use std::collections::HashMap;
use std::io::Read;
use std::path::Path;
use std::time::Duration;

use net_trust::sidecar::resolve_relative_url;
use rusqlite::{Connection, OptionalExtension};
use ureq::ResponseExt;

use super::database::{SnapshotScratch, snapshot_database};
use super::icons::{AppIcon, application, application_icon};
use super::sites::cookie_site;
use super::sources::profile_folder;
use super::BrowserEngineKind;

/// Icons this wide look right at the sizes a list draws them.
const WIDTH: i64 = 32;

/// How long a site has to give its icon, and the most its page and the icon may weigh.
const PATIENCE: Duration = Duration::from_secs(6);
const MOST_PAGE: u64 = 1024 * 1024;
const MOST_ICON: u64 = 512 * 1024;

/// Writes an icon to `folder` for every one of `sites` the profile has one for, and returns the
/// files' names by site.
pub fn write_site_icons(
    source_id: &str,
    profile_id: &str,
    sites: &[&str],
    scratch: &SnapshotScratch,
    folder: &Path,
) -> HashMap<String, String> {
    let Some((engine, profile)) = profile_folder(source_id, profile_id) else {
        return HashMap::new();
    };
    let (file, pages, icon) = match engine {
        BrowserEngineKind::Chromium => (
            "Favicons",
            "SELECT page_url, icon_id FROM icon_mapping",
            "SELECT image_data FROM favicon_bitmaps WHERE icon_id = ?1 AND length(image_data) > 0 \
             ORDER BY width < ?2, width LIMIT 1",
        ),
        BrowserEngineKind::Firefox => (
            "favicons.sqlite",
            "SELECT p.page_url, m.icon_id FROM moz_pages_w_icons p JOIN moz_icons_to_pages m ON m.page_id = p.id",
            "SELECT data FROM moz_icons WHERE icon_url = (SELECT icon_url FROM moz_icons WHERE id = ?1) \
             AND length(data) > 0 ORDER BY width < ?2, width LIMIT 1",
        ),
        BrowserEngineKind::Safari => return HashMap::new(),
    };
    let found = snapshot_database(&profile.join(file), scratch, |conn| {
        let ids = icon_ids(conn, pages, sites)?;
        let mut bytes = conn.prepare(icon)?;
        let mut found = Vec::new();
        for (site, id) in ids {
            let icon: Option<Vec<u8>> = bytes.query_row((id, WIDTH), |row| row.get(0)).optional()?;
            found.extend(icon.map(|icon| (site, icon)));
        }
        Ok(found)
    });
    let written = found.unwrap_or_default().into_iter().filter_map(|(site, icon)| {
        let name = write(folder, &format!("{source_id}-{site}"), &icon)?;
        Some((site, name))
    });
    written.collect()
}

/// The icon of each site's page with the shortest address, which is its front page if it was visited.
fn icon_ids(conn: &Connection, pages: &str, sites: &[&str]) -> Result<Vec<(String, i64)>, rusqlite::Error> {
    let mut best: HashMap<&str, (usize, i64)> = HashMap::new();
    let mut pages = conn.prepare(pages)?;
    let mut rows = pages.query([])?;
    while let Some(row) = rows.next()? {
        let (url, id): (String, i64) = (row.get(0)?, row.get(1)?);
        let host = url.split_once("://").map_or("", |(_, rest)| rest.split(['/', ':', '?', '#']).next().unwrap_or(""));
        let site = cookie_site(host);
        let Some(site) = sites.iter().find(|each| site.as_deref() == Some(**each)) else {
            continue;
        };
        let length = url.len();
        let shortest = best.entry(site).or_insert((length, id));
        if length < shortest.0 {
            *shortest = (length, id);
        }
    }
    Ok(best.into_iter().map(|(site, (_, id))| (site.to_owned(), id)).collect())
}

/// The icon `site` has at its own address, kept in `folder` once it was asked for. Nobody but the
/// site hears about it.
pub fn site_own_icon(site: &str, folder: &Path) -> Option<String> {
    let name = format!("own-{site}");
    let kept = EXTENSIONS.iter().map(|extension| format!("{name}.{extension}"));
    if let Some(kept) = kept.into_iter().find(|kept| folder.join(kept).is_file()) {
        return Some(kept);
    }
    let agent = ureq::Agent::config_builder().timeout_global(Some(PATIENCE)).https_only(true).build().new_agent();
    let get = |url: &str, most: u64| -> Option<(String, Vec<u8>)> {
        let answer = agent.get(url).header("user-agent", "Mozilla/5.0").call().ok()?;
        let at = answer.get_uri().to_string();
        let mut read = Vec::new();
        answer.into_body().into_reader().take(most).read_to_end(&mut read).ok()?;
        Some((at, read))
    };
    let front = format!("https://{site}/");
    let named = get(&front, MOST_PAGE).and_then(|(at, page)| {
        let link = icon_link(&String::from_utf8_lossy(&page))?;
        Some(resolve_relative_url(&at, &link))
    });
    let usual = format!("{front}favicon.ico");
    [named, Some(usual)].into_iter().flatten().find_map(|url| write(folder, &name, &get(&url, MOST_ICON)?.1))
}

/// The address of the icon a page names that is drawn best at `WIDTH`.
fn icon_link(page: &str) -> Option<String> {
    let lower = page.to_ascii_lowercase();
    let mut best: Option<(i64, String)> = None;
    for (start, _) in lower.match_indices("<link") {
        let Some(length) = lower[start..].find('>') else { break };
        let end = start + length;
        let attribute = |name: &str| attribute(&page[start..end], &lower[start..end], name);
        let rel = attribute("rel").unwrap_or_default().to_ascii_lowercase();
        let icon = rel.split_ascii_whitespace().any(|each| each == "icon" || each == "apple-touch-icon");
        let Some(href) = attribute("href").filter(|href| icon && !href.starts_with("data:")) else {
            continue;
        };
        let sizes = attribute("sizes").unwrap_or_default().to_ascii_lowercase();
        let width = sizes.split('x').next().and_then(|width| width.parse::<i64>().ok());
        let off = match width {
            _ if href.ends_with(".svg") => 0,
            Some(width) if width >= WIDTH => width - WIDTH,
            Some(width) => 1_000 + WIDTH - width,
            None => 500,
        };
        if best.as_ref().is_none_or(|(least, _)| off < *least) {
            best = Some((off, href.replace("&amp;", "&")));
        }
    }
    best.map(|(_, href)| href)
}

fn attribute(tag: &str, lower: &str, name: &str) -> Option<String> {
    let after = lower.match_indices(name).find_map(|(at, _)| {
        let value = lower[at + name.len()..].trim_start().strip_prefix('=')?;
        let own_word = lower[..at].ends_with(|c: char| c.is_ascii_whitespace() || c == '"' || c == '\'');
        own_word.then(|| lower.len() - value.trim_start().len())
    })?;
    let value = &tag[after..];
    let quote = value.chars().next().filter(|c| matches!(c, '"' | '\''));
    let value = match quote {
        Some(quote) => value[1..].split(quote).next()?,
        None => value.split_ascii_whitespace().next()?,
    };
    Some(value.trim().to_owned()).filter(|value| !value.is_empty())
}

/// Puts the browser's logo in `folder` and returns the file's name.
pub fn write_browser_icon(source_id: &str, folder: &Path) -> Option<String> {
    macro_rules! logo {
        ($file:literal) => {
            Some(include_bytes!(concat!("../../../../../../assets/browsers/", $file)).as_slice())
        };
    }
    let logo = match source_id {
        "brave" => logo!("brave.svg"),
        "chrome" => logo!("chrome.svg"),
        "chromium" => logo!("chromium.svg"),
        "edge" => logo!("edge.svg"),
        "firefox" | "firefox-snap" => logo!("firefox.svg"),
        "helium" => logo!("helium.png"),
        "librewolf" => logo!("librewolf.svg"),
        "opera" => logo!("opera.svg"),
        "safari" => logo!("safari.svg"),
        "vivaldi" => logo!("vivaldi.svg"),
        "zen" => logo!("zen.png"),
        _ => None,
    };
    if let Some(logo) = logo {
        return write(folder, source_id, logo);
    }
    match application(source_id).and_then(|app| application_icon(&app)) {
        Some(AppIcon::Png(png)) => write(folder, source_id, &png),
        _ => None,
    }
}

const EXTENSIONS: [&str; 5] = ["png", "svg", "ico", "webp", "jpg"];

/// Writes an icon under `name` with the extension its bytes call for, and returns the file's name.
fn write(folder: &Path, name: &str, icon: &[u8]) -> Option<String> {
    let start = &icon[..icon.len().min(1_024)];
    let extension = match start {
        [0x89, b'P', b'N', b'G', ..] => "png",
        [0, 0, 1, 0, ..] => "ico",
        [b'R', b'I', b'F', b'F', _, _, _, _, b'W', b'E', b'B', b'P', ..] => "webp",
        [0xFF, 0xD8, 0xFF, ..] => "jpg",
        _ if String::from_utf8_lossy(start).contains("<svg") => "svg",
        _ => return None,
    };
    let file = format!("{name}.{extension}");
    let path = folder.join(&file);
    if file.contains('/') {
        return None;
    }
    if std::fs::read(&path).is_ok_and(|kept| kept == icon) {
        return Some(file);
    }
    std::fs::create_dir_all(folder).and_then(|()| std::fs::write(path, icon)).ok()?;
    Some(file)
}

#[cfg(test)]
mod tests {
    use super::icon_link;

    #[test]
    fn a_page_names_the_icon_that_is_drawn_best_small() {
        let page = |links: &str| format!("<!doctype html><HEAD>{links}</head>");
        let named = |links: &str| icon_link(&page(links));
        assert_eq!(
            named(r#"<link rel="icon" sizes="16x16" href="/a.png"><link sizes=48x48 href='/b.png?v=1&amp;w=2' rel='shortcut icon'><link rel="apple-touch-icon" sizes="180x180" href="/c.png">"#).as_deref(),
            Some("/b.png?v=1&w=2")
        );
        assert_eq!(named(r#"<link rel="mask-icon" href="/m.svg"><link rel="stylesheet" href="/s.css">"#), None);
        assert_eq!(named(r#"<link rel="icon" href="data:image/png;base64,AA"><link data-href="/no" rel=icon href=/i.svg>"#).as_deref(), Some("/i.svg"));
        assert_eq!(named("<link rel=icon"), None);
    }
}
