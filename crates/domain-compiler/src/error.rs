//! The single error type of the compiler.

use crate::domain::DomainError;
use std::{error::Error, fmt, io};

/// Everything that can make a compilation fail.
///
/// Errors that come from a specific input carry the input's display name
/// (`source`, usually the file name) and, where one exists, the 1-based line.
///
/// ```
/// use domain_compiler::{CompileError, SourceText, compile};
///
/// let input = SourceText::new("domains.txt", "#TOTAL_LINES=1\nok.test\nbad..test\n");
/// let err = compile(&[input], &[]).unwrap_err();
/// assert!(matches!(err, CompileError::InvalidDomain { line: 3, .. }));
/// assert_eq!(
///     err.to_string(),
///     "domains.txt:3: invalid domain `bad..test`: host name has an empty label",
/// );
/// ```
#[derive(Debug)]
pub enum CompileError {
    /// No input lists were given.
    NoSources,
    /// An input has no non-blank line at all.
    EmptySource {
        /// Display name of the input.
        source: String,
    },
    /// A plain domain list contains a line that is not a valid host name.
    InvalidDomain {
        /// Display name of the input.
        source: String,
        /// 1-based line number.
        line: usize,
        /// The offending line, trimmed.
        value: String,
        /// Why the line was rejected.
        reason: DomainError,
    },
    /// A `#TOTAL_LINES=` header is not a non-negative integer.
    InvalidTotalLines {
        /// Display name of the input.
        source: String,
        /// 1-based line number of the header.
        line: usize,
    },
    /// A plain list has no domains, or fewer/more than its `#TOTAL_LINES=` header declares.
    IncompleteList {
        /// Display name of the input.
        source: String,
        /// Value of the `#TOTAL_LINES=` header, if present.
        expected: Option<usize>,
        /// Number of domain lines actually read.
        actual: usize,
    },
    /// An Adblock Plus list yields no usable host after exceptions are applied.
    NoUsableAbpRules {
        /// Display name of the input.
        source: String,
    },
    /// The scoped exception file is not valid.
    ScopedExceptions {
        /// Display name of the exception file.
        source: String,
        /// 1-based line of the problem as reported by the JSON parser.
        line: usize,
        /// 1-based column of the problem as reported by the JSON parser.
        column: usize,
        /// Human-readable description.
        message: String,
    },
    /// Two scoped exceptions are identical after normalization.
    DuplicateScopedException {
        /// Display name of the exception file.
        source: String,
        /// 0-based array index of the second occurrence.
        index: usize,
    },
    /// Reading an input or writing an output failed.
    Io {
        /// Path that was being read or written.
        path: String,
        /// The underlying I/O error.
        error: io::Error,
    },
    /// Serializing the output failed.
    Serialize {
        /// The underlying serializer error.
        error: serde_json::Error,
    },
    /// The command line is not valid.
    Usage(String),
}

impl fmt::Display for CompileError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            CompileError::NoSources => f.write_str("no input lists were given"),
            CompileError::EmptySource { source } => write!(f, "{source}: empty list"),
            CompileError::InvalidDomain {
                source,
                line,
                value,
                reason,
            } => write!(f, "{source}:{line}: invalid domain `{value}`: {reason}"),
            CompileError::InvalidTotalLines { source, line } => {
                write!(f, "{source}:{line}: invalid #TOTAL_LINES header")
            }
            CompileError::IncompleteList {
                source,
                expected: Some(expected),
                actual,
            } => write!(
                f,
                "{source}: incomplete list: #TOTAL_LINES={expected} but {actual} domain lines were read"
            ),
            CompileError::IncompleteList {
                source,
                expected: None,
                ..
            } => write!(f, "{source}: list contains no domains"),
            CompileError::NoUsableAbpRules { source } => {
                write!(f, "{source}: Adblock Plus list yields no usable host rules")
            }
            CompileError::ScopedExceptions {
                source,
                line,
                column,
                message,
            } => write!(f, "{source}:{line}:{column}: {message}"),
            CompileError::DuplicateScopedException { source, index } => {
                write!(f, "{source}: duplicate scoped exception at index {index}")
            }
            CompileError::Io { path, error } => write!(f, "{path}: {error}"),
            CompileError::Serialize { error } => write!(f, "cannot serialize output: {error}"),
            CompileError::Usage(message) => f.write_str(message),
        }
    }
}

impl Error for CompileError {
    fn source(&self) -> Option<&(dyn Error + 'static)> {
        match self {
            CompileError::InvalidDomain { reason, .. } => Some(reason),
            CompileError::Io { error, .. } => Some(error),
            CompileError::Serialize { error } => Some(error),
            CompileError::NoSources
            | CompileError::EmptySource { .. }
            | CompileError::InvalidTotalLines { .. }
            | CompileError::IncompleteList { .. }
            | CompileError::NoUsableAbpRules { .. }
            | CompileError::ScopedExceptions { .. }
            | CompileError::DuplicateScopedException { .. }
            | CompileError::Usage(_) => None,
        }
    }
}
