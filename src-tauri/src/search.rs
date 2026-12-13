use grep_matcher::Matcher;
use grep_regex::{RegexMatcher, RegexMatcherBuilder};
use grep_searcher::{SearcherBuilder, Sink, SinkMatch};
use serde::{Deserialize, Serialize};
use std::{
    cmp::Ordering,
    fs,
    path::{Path, PathBuf},
};

#[derive(Clone, Copy, Default, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub(crate) enum SearchSort {
    #[default]
    Newest,
    Oldest,
    Occurrences,
    Filename,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ContentMatch {
    path: String,
    line_number: usize,
    line_text: String,
    offset: usize,
    updated_at: u64,
    occurrences: usize,
}

fn compare_files(left: &ContentMatch, right: &ContentMatch, sort: SearchSort) -> Ordering {
    let rank = match sort {
        SearchSort::Newest => right.updated_at.cmp(&left.updated_at),
        SearchSort::Oldest => left.updated_at.cmp(&right.updated_at),
        SearchSort::Occurrences => right.occurrences.cmp(&left.occurrences),
        SearchSort::Filename => Ordering::Equal,
    };
    rank.then_with(|| {
        let name = |path: &str| path.rsplit('/').next().unwrap_or(path).to_lowercase();
        name(&left.path).cmp(&name(&right.path))
    })
    .then_with(|| left.path.to_lowercase().cmp(&right.path.to_lowercase()))
    .then_with(|| left.path.cmp(&right.path))
    .then_with(|| left.line_number.cmp(&right.line_number))
    .then_with(|| left.offset.cmp(&right.offset))
}

// Paths are collected or resolved safely by the command before reaching here.
pub(crate) fn search_files(
    root: &Path,
    mut files: Vec<PathBuf>,
    query: &str,
    limit: usize,
    sort: SearchSort,
) -> Result<Vec<ContentMatch>, String> {
    let query = query.trim();
    if query.is_empty() || limit == 0 {
        return Ok(Vec::new());
    }
    let matcher = RegexMatcherBuilder::new()
        .case_insensitive(true)
        .line_terminator(Some(b'\n'))
        .build(&regex::escape(query))
        .map_err(|err| format!("Could not build search matcher: {err}"))?;
    files.sort();
    files.dedup();
    let mut ranked_files = files
        .into_iter()
        .map(|file| {
            Ok((
                ContentMatch {
                    path: super::to_posix_relative(root, &file)?,
                    updated_at: fs::metadata(&file)
                        .as_ref()
                        .map(super::modified_ms)
                        .unwrap_or(0),
                    occurrences: 0,
                    line_number: 0,
                    line_text: String::new(),
                    offset: 0,
                },
                file,
            ))
        })
        .collect::<Result<Vec<_>, String>>()?;
    ranked_files.sort_by(|(left, _), (right, _)| compare_files(left, right, sort));

    let mut matches = Vec::new();
    for (info, file) in ranked_files {
        if matches.len() >= limit && sort != SearchSort::Occurrences {
            break;
        }
        let mut sink = NoteSearchSink {
            matcher: &matcher,
            info,
            matches: Vec::new(),
            limit,
        };
        let _ = SearcherBuilder::new()
            .line_number(true)
            .multi_line(false)
            .build()
            .search_path(&matcher, &file, &mut sink);
        // Count the entire file, including repeated matches on one line and
        // matches beyond the snippet limit. Keep only bounded preview data.
        for found in &mut sink.matches {
            found.occurrences = sink.info.occurrences;
        }
        matches.extend(sink.matches);
        if sort == SearchSort::Occurrences {
            // Later files can outrank earlier ones even after the limit is met.
            matches.sort_by(|left, right| compare_files(left, right, sort));
        }
        matches.truncate(limit);
    }
    Ok(matches)
}

struct NoteSearchSink<'a> {
    matcher: &'a RegexMatcher,
    info: ContentMatch,
    matches: Vec<ContentMatch>,
    limit: usize,
}

impl Sink for NoteSearchSink<'_> {
    type Error = std::io::Error;

    fn matched(
        &mut self,
        _searcher: &grep_searcher::Searcher,
        mat: &SinkMatch<'_>,
    ) -> Result<bool, Self::Error> {
        let bytes = mat.bytes();
        let mut first = None;
        self.matcher
            .find_iter(bytes, |found| {
                first.get_or_insert(found.start());
                self.info.occurrences += 1;
                true
            })
            .map_err(|err| std::io::Error::new(std::io::ErrorKind::Other, err.to_string()))?;
        if let Some(start) = first.filter(|_| self.matches.len() < self.limit) {
            let text = String::from_utf8_lossy(bytes);
            self.matches.push(ContentMatch {
                path: self.info.path.clone(),
                line_number: mat.line_number().unwrap_or(0) as usize,
                line_text: super::collapse_whitespace(text.trim_end_matches(['\r', '\n']))
                    .chars()
                    .take(220)
                    .collect(),
                offset: mat.absolute_byte_offset() as usize + start,
                updated_at: self.info.updated_at,
                occurrences: 0,
            });
        }
        Ok(true)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{
        sync::atomic::{AtomicUsize, Ordering as AtomicOrdering},
        time::{Duration, UNIX_EPOCH},
    };

    static NEXT_ROOT: AtomicUsize = AtomicUsize::new(0);

    struct TestVault(PathBuf);

    impl TestVault {
        fn new() -> Self {
            let root = std::env::temp_dir().join(format!(
                "bricriu-search-{}-{}-{}",
                std::process::id(),
                super::super::now_ms(),
                NEXT_ROOT.fetch_add(1, AtomicOrdering::Relaxed)
            ));
            fs::create_dir_all(&root).unwrap();
            Self(root)
        }

        fn note(&self, path: &str, body: &str, modified: u64) -> PathBuf {
            let file = self.0.join(path);
            fs::create_dir_all(file.parent().unwrap()).unwrap();
            fs::write(&file, body).unwrap();
            fs::File::options()
                .write(true)
                .open(&file)
                .unwrap()
                .set_times(
                    fs::FileTimes::new().set_modified(UNIX_EPOCH + Duration::from_secs(modified)),
                )
                .unwrap();
            file
        }
    }

    impl Drop for TestVault {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn dates_and_filenames_rank_before_limiting_results() {
        let vault = TestVault::new();
        let files = vec![
            vault.note("a/zulu.md", "needle", 2000),
            vault.note("z/Alpha.md", "needle", 1000),
        ];
        for (sort, expected) in [
            (SearchSort::default(), "a/zulu.md"),
            (SearchSort::Oldest, "z/Alpha.md"),
            (SearchSort::Filename, "z/Alpha.md"),
        ] {
            let matches = search_files(&vault.0, files.clone(), "needle", 1, sort).unwrap();
            assert_eq!(matches.len(), 1);
            assert_eq!(matches[0].path, expected);
        }
    }

    #[test]
    fn occurrences_include_repeats_and_lines_beyond_the_limit() {
        let vault = TestVault::new();
        let files = vec![
            vault.note("first.md", "needle\nneedle\n", 2000),
            vault.note("last.md", "é NEEDLE needle\r\nneedle\r\nneedle", 1000),
        ];
        let matches = search_files(&vault.0, files, "needle", 1, SearchSort::Occurrences).unwrap();
        assert_eq!(matches[0].path, "last.md");
        assert_eq!(matches[0].occurrences, 4);
        assert_eq!(matches[0].line_number, 1);
        assert_eq!(matches[0].offset, "é ".len());
        assert_eq!(matches[0].updated_at, 1_000_000);
    }

    #[test]
    fn ties_are_deterministic_and_snippets_keep_document_order() {
        let vault = TestVault::new();
        let a = vault.note("z/Alpha.md", "needle\nneedle", 1000);
        let b = vault.note("a/beta.md", "needle needle", 1000);
        let matches = search_files(
            &vault.0,
            vec![b, a.clone(), a],
            "needle",
            80,
            SearchSort::Occurrences,
        )
        .unwrap();
        assert_eq!(
            matches
                .iter()
                .map(|m| (m.path.as_str(), m.line_number))
                .collect::<Vec<_>>(),
            vec![("z/Alpha.md", 1), ("z/Alpha.md", 2), ("a/beta.md", 1)]
        );
    }

    #[test]
    fn scope_empty_queries_and_literal_matching_are_preserved() {
        let vault = TestVault::new();
        let file = vault.note("included.md", "[a] [A]\nabc", 1000);
        vault.note("excluded.md", "[a] [a] [a]", 2000);
        let matches = search_files(
            &vault.0,
            vec![file.clone()],
            "[a]",
            80,
            SearchSort::Occurrences,
        )
        .unwrap();
        assert_eq!(matches.len(), 1);
        assert_eq!(matches[0].occurrences, 2);
        assert!(
            search_files(&vault.0, vec![], "[a]", 80, SearchSort::Newest)
                .unwrap()
                .is_empty()
        );
        assert!(
            search_files(&vault.0, vec![file], "  ", 80, SearchSort::Newest)
                .unwrap()
                .is_empty()
        );
    }
}
