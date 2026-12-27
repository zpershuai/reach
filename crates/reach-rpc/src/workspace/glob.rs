pub(super) fn is_atomic_write_temp(name: &str) -> bool {
    // Matches `.{name}.{uuid}.tmp` produced by atomic_write.
    if !name.starts_with('.') || !name.ends_with(".tmp") {
        return false;
    }
    let body = &name[1..name.len() - 4];
    body.contains('.')
}

pub(super) fn ignore_source(pattern: &str) -> String {
    let trimmed = pattern.trim_matches('/');
    if pattern.starts_with('/') || trimmed.contains('/') {
        glob_source(trimmed)
    } else {
        glob_source(&format!("**/{trimmed}"))
    }
}

pub(super) fn glob_source(pattern: &str) -> String {
    let mut source = String::new();
    let mut characters = pattern.chars().peekable();
    while let Some(character) = characters.next() {
        match character {
            '*' if characters.peek() == Some(&'*') => {
                characters.next();
                if characters.peek() == Some(&'/') {
                    characters.next();
                    source.push_str(r"(?:[\s\S]*/)?");
                } else {
                    source.push_str(r"[\s\S]*");
                }
            }
            '*' => source.push_str("[^/]*"),
            '?' => source.push_str("[^/]"),
            other => source.push_str(&regex::escape(&other.to_string())),
        }
    }
    format!(r"\A{source}\z")
}

#[cfg(test)]
mod tests {
    use crate::{FsGlobParams, WorkspaceFilesystem};
    use std::fs;

    #[test]
    fn glob_patterns_match_independent_expected_fixtures() {
        let fixture: serde_json::Value =
            serde_json::from_str(include_str!("../../../../fixtures/glob-patterns.json")).unwrap();
        let root = tempfile::tempdir().unwrap();
        for path in fixture["paths"].as_array().unwrap() {
            let file = root.path().join(path.as_str().unwrap());
            fs::create_dir_all(file.parent().unwrap()).unwrap();
            fs::write(file, "fixture").unwrap();
        }
        let mut workspace =
            WorkspaceFilesystem::new([("fixture".into(), root.path().into())].into());
        for case in fixture["cases"].as_array().unwrap() {
            let pattern = case["pattern"].as_str().unwrap();
            let result = workspace
                .glob(&FsGlobParams {
                    workspace: "fixture".into(),
                    path: ".".into(),
                    pattern: pattern.into(),
                    max_results: 100,
                    respect_gitignore: false,
                    cursor: None,
                })
                .unwrap();
            let mut expected: Vec<String> =
                serde_json::from_value(case["matches"].clone()).unwrap();
            expected.sort();
            assert_eq!(result.matches, expected, "pattern: {pattern}");
        }
    }
}
