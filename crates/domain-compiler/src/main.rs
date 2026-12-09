//! Command-line entry point: argument parsing and file I/O only.

use domain_compiler::{
    CompileError, SourceText, compile_cosmetic, compile_with_report, parse_scoped_exceptions,
};
use std::{
    ffi::OsString,
    fs,
    path::{Path, PathBuf},
    process::ExitCode,
};

const USAGE: &str = "usage: domain-compiler [--exceptions PATH] [--report PATH] [--cosmetic PATH] INPUT [INPUT...] OUTPUT";

#[derive(Debug, PartialEq, Eq)]
struct Args {
    exceptions: Option<PathBuf>,
    report: Option<PathBuf>,
    cosmetic: Option<PathBuf>,
    inputs: Vec<PathBuf>,
    output: PathBuf,
}

/// Stores the value following `flag` into `slot`, rejecting a missing value or a repeat.
fn take_path(
    flag: &str,
    slot: &mut Option<PathBuf>,
    raw: &mut impl Iterator<Item = OsString>,
) -> Result<(), CompileError> {
    let value = raw
        .next()
        .ok_or_else(|| CompileError::Usage(format!("{flag} needs a path\n{USAGE}")))?;
    if slot.replace(PathBuf::from(value)).is_some() {
        return Err(CompileError::Usage(format!("duplicate {flag} option")));
    }
    Ok(())
}

fn parse_args(mut raw: impl Iterator<Item = OsString>) -> Result<Args, CompileError> {
    let mut exceptions = None;
    let mut report = None;
    let mut cosmetic = None;
    let mut positional = Vec::new();
    while let Some(arg) = raw.next() {
        if arg == "--exceptions" {
            take_path("--exceptions", &mut exceptions, &mut raw)?;
        } else if arg == "--report" {
            take_path("--report", &mut report, &mut raw)?;
        } else if arg == "--cosmetic" {
            take_path("--cosmetic", &mut cosmetic, &mut raw)?;
        } else {
            positional.push(PathBuf::from(arg));
        }
    }
    let usage = || CompileError::Usage(USAGE.to_owned());
    let output = positional.pop().ok_or_else(usage)?;
    if positional.is_empty() {
        return Err(usage());
    }
    Ok(Args {
        exceptions,
        report,
        cosmetic,
        inputs: positional,
        output,
    })
}

fn read(path: &Path) -> Result<String, CompileError> {
    fs::read_to_string(path).map_err(|error| CompileError::Io {
        path: path.display().to_string(),
        error,
    })
}

fn write(path: &Path, bytes: &[u8]) -> Result<(), CompileError> {
    fs::write(path, bytes).map_err(|error| CompileError::Io {
        path: path.display().to_string(),
        error,
    })
}

/// Writes via a sibling temp file and a rename, so concurrent builds never
/// leave a half-written report behind.
fn write_atomically(path: &Path, bytes: &[u8]) -> Result<(), CompileError> {
    let io_error = |error| CompileError::Io {
        path: path.display().to_string(),
        error,
    };
    if let Some(parent) = path.parent().filter(|p| !p.as_os_str().is_empty()) {
        fs::create_dir_all(parent).map_err(io_error)?;
    }
    let mut temp_name = path.file_name().unwrap_or_default().to_owned();
    temp_name.push(format!(".tmp-{}", std::process::id()));
    let temp = path.with_file_name(temp_name);
    write(&temp, bytes)?;
    fs::rename(&temp, path).map_err(|error| {
        // Best effort: a stale temp file is harmless but untidy.
        let _ = fs::remove_file(&temp);
        io_error(error)
    })
}

/// File name used in diagnostics and the report (no directories, so output is
/// identical across checkouts).
fn display_name(path: &Path) -> String {
    path.file_name().map_or_else(
        || path.display().to_string(),
        |name| name.to_string_lossy().into_owned(),
    )
}

fn run() -> Result<(), CompileError> {
    let args = parse_args(std::env::args_os().skip(1))?;

    let texts: Vec<(String, String)> = args
        .inputs
        .iter()
        .map(|path| Ok((display_name(path), read(path)?)))
        .collect::<Result<_, CompileError>>()?;
    let sources: Vec<SourceText<'_>> = texts
        .iter()
        .map(|(name, text)| SourceText::new(name, text))
        .collect();

    let exceptions = match &args.exceptions {
        Some(path) => parse_scoped_exceptions(&display_name(path), &read(path)?)?,
        None => Vec::new(),
    };

    let mut compiled = compile_with_report(&sources, &exceptions)?;
    let serialize = |error| CompileError::Serialize { error };
    if let Some(path) = &args.cosmetic {
        let cosmetic = compile_cosmetic(&sources);
        let mut bytes = serde_json::to_vec(&cosmetic.rules).map_err(serialize)?;
        bytes.push(b'\n');
        write_atomically(path, &bytes)?;
        println!(
            "Compiled {} element hiding selectors",
            cosmetic.report.output.generic_selectors + cosmetic.report.output.site_selectors
        );
        compiled.report.cosmetic = Some(cosmetic.report);
    }
    write(
        &args.output,
        &serde_json::to_vec(&compiled.rules).map_err(serialize)?,
    )?;
    println!("Compiled {} static rules", compiled.rules.len());

    if let Some(path) = &args.report {
        let mut bytes = serde_json::to_vec_pretty(&compiled.report).map_err(serialize)?;
        bytes.push(b'\n');
        write_atomically(path, &bytes)?;
        println!("Compile report: {}", compiled.report.summary());
    }
    Ok(())
}

fn main() -> ExitCode {
    match run() {
        Ok(()) => ExitCode::SUCCESS,
        Err(error) => {
            eprintln!("domain-compiler: {error}");
            ExitCode::FAILURE
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn args(list: &[&str]) -> Result<Args, CompileError> {
        parse_args(list.iter().map(OsString::from))
    }

    #[test]
    fn parses_optional_flags_in_any_position() {
        let parsed = args(&[
            "a.txt",
            "--report",
            "r.json",
            "b.txt",
            "--exceptions",
            "e.json",
            "--cosmetic",
            "c.json",
            "out.json",
        ])
        .unwrap();
        assert_eq!(
            parsed,
            Args {
                exceptions: Some("e.json".into()),
                report: Some("r.json".into()),
                cosmetic: Some("c.json".into()),
                inputs: vec!["a.txt".into(), "b.txt".into()],
                output: "out.json".into(),
            }
        );
        assert_eq!(args(&["a.txt", "out.json"]).unwrap().report, None);
    }

    #[test]
    fn rejects_bad_command_lines() {
        for bad in [
            &["out.json"][..],
            &[][..],
            &["a.txt", "out.json", "--report"][..],
            &["--report", "r1", "--report", "r2", "a.txt", "out.json"][..],
            &[
                "--exceptions",
                "e1",
                "--exceptions",
                "e2",
                "a.txt",
                "out.json",
            ][..],
        ] {
            assert!(matches!(args(bad), Err(CompileError::Usage(_))), "{bad:?}");
        }
    }
}
