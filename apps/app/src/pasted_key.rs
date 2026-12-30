//! Keys and tokens that say what they are by how they start, so one pasted into a message can be
//! kept out of it.

const LEAST: usize = 20;
const MOST: usize = 4096;

/// How each starts, and what to call it. The first that fits counts.
const KNOWN: [(&str, &str); 26] = [
    ("sk_test_", "STRIPE_SECRET_KEY"),
    ("sk_live_", "STRIPE_SECRET_KEY"),
    ("rk_test_", "STRIPE_SECRET_KEY"),
    ("rk_live_", "STRIPE_SECRET_KEY"),
    ("whsec_", "STRIPE_WEBHOOK_SECRET"),
    ("ghp_", "GITHUB_TOKEN"),
    ("gho_", "GITHUB_TOKEN"),
    ("ghs_", "GITHUB_TOKEN"),
    ("ghu_", "GITHUB_TOKEN"),
    ("github_pat_", "GITHUB_TOKEN"),
    ("glpat-", "GITLAB_TOKEN"),
    ("npm_", "NPM_TOKEN"),
    ("sk-ant-", "ANTHROPIC_API_KEY"),
    ("sk-or-", "OPENROUTER_API_KEY"),
    ("sk-", "OPENAI_API_KEY"),
    ("xoxb-", "SLACK_BOT_TOKEN"),
    ("xoxp-", "SLACK_TOKEN"),
    ("xapp-", "SLACK_APP_TOKEN"),
    ("AKIA", "AWS_ACCESS_KEY_ID"),
    ("AIza", "GOOGLE_API_KEY"),
    ("lin_api_", "LINEAR_API_KEY"),
    ("ntn_", "NOTION_TOKEN"),
    ("phx_", "POSTHOG_API_KEY"),
    ("vcp_", "VERCEL_TOKEN"),
    ("hf_", "HUGGING_FACE_TOKEN"),
    ("SG.", "SENDGRID_API_KEY"),
];

/// What to call the key `text` is, when it is one and nothing else.
pub fn name_of(text: &str) -> Option<&'static str> {
    let key = text.trim();
    let shaped = |c: char| c.is_ascii_alphanumeric() || "_-.".contains(c);
    let random = key
        .chars()
        .any(|c| c.is_ascii_digit() || c.is_ascii_uppercase());
    if !(LEAST..=MOST).contains(&key.len()) || !key.chars().all(shaped) || !random {
        return None;
    }
    let (_, name) = KNOWN.iter().find(|(start, _)| key.starts_with(start))?;
    Some(name)
}

#[cfg(test)]
mod tests {
    use super::name_of;

    #[test]
    fn a_key_is_told_from_what_only_mentions_one() {
        assert_eq!(
            name_of("sk_test_51Nx8QeR2pT0yVh3uAbC\n"),
            Some("STRIPE_SECRET_KEY")
        );
        assert_eq!(
            name_of("sk-ant-api03-Zm9vYmFyMTIz"),
            Some("ANTHROPIC_API_KEY")
        );
        assert_eq!(
            name_of(&format!("hf_{}", "QwErTyUiOp".repeat(3))),
            Some("HUGGING_FACE_TOKEN")
        );
        for text in [
            "sk_test_",
            "sk-learn-is-a-library-for-python",
            "Use sk_test_51Nx8QeR2pT0yVh3uAbC",
            "npm_config_registry_for_us",
            "https://example.com/sk-1234567890123",
        ] {
            assert_eq!(name_of(text), None, "{text}");
        }
    }
}
