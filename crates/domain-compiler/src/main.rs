//! Command-line entry point: argument parsing and file I/O only.

use domain_compiler::{
    CompileError, ParamsReport, SourceText, StrictReport, compile_cosmetic, compile_params,
    compile_strict, compile_with_report, parse_scoped_exceptions,
};
use serde::Serialize;
use std::{
    ffi::OsString,
    fs,
    path::{Path, PathBuf},
    process::ExitCode,
};

const USAGE: &str = "usage: domain-compiler [--exceptions PATH] [--report PATH] [--cosmetic PATH] [--strict PATH] [--params PATH] INPUT [INPUT...] OUTPUT
       domain-compiler --no-network [--hosts] [--strict PATH] [--params PATH] [--report PATH] INPUT [INPUT...]";

#[derive(Debug, PartialEq, Eq)]
struct Args {
    exceptions: Option<PathBuf>,
    report: Option<PathBuf>,
    cosmetic: Option<PathBuf>,
    strict: Option<PathBuf>,
    params: Option<PathBuf>,
    /// Every host of a non-ABP input is a strict blocking host.
    hosts: bool,
    inputs: Vec<PathBuf>,
    /// The static ruleset; `None` with `--no-network`.
    output: Option<PathBuf>,
}

/// The report of a `--no-network` run.
#[derive(Serialize)]
struct NavigationReport {
    #[serde(skip_serializing_if = "Option::is_none")]
    strict: Option<StrictReport>,
    #[serde(skip_serializing_if = "Option::is_none")]
    params: Option<ParamsReport>,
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
    let mut strict = None;
    let mut params = None;
    let mut hosts = false;
    let mut no_network = false;
    let mut positional = Vec::new();
    while let Some(arg) = raw.next() {
        if arg == "--exceptions" {
            take_path("--exceptions", &mut exceptions, &mut raw)?;
        } else if arg == "--report" {
            take_path("--report", &mut report, &mut raw)?;
        } else if arg == "--cosmetic" {
            take_path("--cosmetic", &mut cosmetic, &mut raw)?;
        } else if arg == "--strict" {
            take_path("--strict", &mut strict, &mut raw)?;
        } else if arg == "--params" {
            take_path("--params", &mut params, &mut raw)?;
        } else if arg == "--hosts" {
            hosts = true;
        } else if arg == "--no-network" {
            no_network = true;
        } else {
            positional.push(PathBuf::from(arg));
        }
    }
    let usage = || CompileError::Usage(USAGE.to_owned());
    let output = if no_network {
        // Only the navigation data: no static ruleset, nothing that belongs to one.
        if (strict.is_none() && params.is_none()) || cosmetic.is_some() || exceptions.is_some() {
            return Err(usage());
        }
        None
    } else {
        if hosts {
            return Err(usage());
        }
        Some(positional.pop().ok_or_else(usage)?)
    };
    if positional.is_empty() {
        return Err(usage());
    }
    Ok(Args {
        exceptions,
        report,
        cosmetic,
        strict,
        params,
        hosts,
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

    let serialize = |error| CompileError::Serialize { error };
    let strict = args.strict.as_ref().map(|path| {
        let strict = compile_strict(&sources, args.hosts);
        (path, strict)
    });
    if let Some((path, strict)) = &strict {
        let mut bytes = serde_json::to_vec(&strict.rules).map_err(serialize)?;
        bytes.push(b'\n');
        write_atomically(path, &bytes)?;
        println!(
            "Compiled {} strict blocking hosts",
            strict.rules.hosts.len()
        );
    }
    let strict_report = strict.map(|(_, strict)| strict.report);
    let params_report = match &args.params {
        Some(path) => {
            let params = compile_params(&sources);
            let mut bytes = serde_json::to_vec(&params.params).map_err(serialize)?;
            bytes.push(b'\n');
            write_atomically(path, &bytes)?;
            println!("Compiled {} tracking parameters", params.params.len());
            Some(params.report)
        }
        None => None,
    };

    let Some(output) = &args.output else {
        if let Some(path) = &args.report {
            let report = NavigationReport {
                strict: strict_report,
                params: params_report,
            };
            let mut bytes = serde_json::to_vec_pretty(&report).map_err(serialize)?;
            bytes.push(b'\n');
            write_atomically(path, &bytes)?;
        }
        return Ok(());
    };

    let exceptions = match &args.exceptions {
        Some(path) => parse_scoped_exceptions(&display_name(path), &read(path)?)?,
        None => Vec::new(),
    };

    let mut compiled = compile_with_report(&sources, &exceptions)?;
    compiled.report.strict = strict_report;
    compiled.report.params = params_report;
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
        output,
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
                strict: None,
                params: None,
                hosts: false,
                inputs: vec!["a.txt".into(), "b.txt".into()],
                output: Some("out.json".into()),
            }
        );
        assert_eq!(args(&["a.txt", "out.json"]).unwrap().report, None);
    }

    #[test]
    fn parses_navigation_only_runs() {
        let parsed = args(&["--no-network", "--hosts", "--strict", "s.json", "hosts.txt"]).unwrap();
        assert_eq!(parsed.output, None);
        assert!(parsed.hosts);
        assert_eq!(parsed.inputs, [PathBuf::from("hosts.txt")]);
        let with_network = args(&["--strict", "s.json", "a.txt", "out.json"]).unwrap();
        assert_eq!(with_network.output, Some("out.json".into()));
        assert!(!with_network.hosts);
        let params = args(&["--no-network", "--params", "p.json", "a.txt", "b.txt"]).unwrap();
        assert_eq!(params.params, Some("p.json".into()));
        assert_eq!(params.inputs.len(), 2);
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
            &["--no-network", "a.txt"][..],
            &["--no-network", "--strict", "s.json"][..],
            &["--params", "p1", "--params", "p2", "a.txt", "out.json"][..],
            &[
                "--no-network",
                "--strict",
                "s.json",
                "--cosmetic",
                "c.json",
                "a.txt",
            ][..],
            &["--hosts", "--strict", "s.json", "a.txt", "out.json"][..],
        ] {
            assert!(matches!(args(bad), Err(CompileError::Usage(_))), "{bad:?}");
        }
    }
}
