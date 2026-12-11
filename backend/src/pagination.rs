//! `?page=&per_page=` handling shared by the list endpoints (#101 B4).

use serde::Deserialize;

pub const DEFAULT_PAGE_SIZE: i64 = 50;
pub const MAX_PAGE_SIZE: i64 = 100;

/// The raw query: both optional.
#[derive(Debug, Default, Deserialize)]
pub struct PageQuery {
    pub page: Option<i64>,
    pub per_page: Option<i64>,
}

/// A resolved page: `page >= 1`, `per_page` in `1..=MAX_PAGE_SIZE`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Page {
    pub page: i64,
    pub per_page: i64,
}

impl PageQuery {
    pub fn resolve(&self) -> Page {
        Page {
            page: self.page.unwrap_or(1).max(1),
            per_page: self
                .per_page
                .unwrap_or(DEFAULT_PAGE_SIZE)
                .clamp(1, MAX_PAGE_SIZE),
        }
    }
}

impl Page {
    /// Rows to skip (SQL `OFFSET`). Saturates: `?page=` is any i64, and an
    /// overflow used to panic (debug) or wrap negative, which Postgres
    /// rejects (a 500). Past the end is simply an empty page.
    pub fn offset(&self) -> i64 {
        (self.page - 1).saturating_mul(self.per_page)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn q(page: Option<i64>, per_page: Option<i64>) -> Page {
        PageQuery { page, per_page }.resolve()
    }

    #[test]
    fn defaults_and_clamps() {
        assert_eq!(
            q(None, None),
            Page {
                page: 1,
                per_page: 50
            }
        );
        assert_eq!(
            q(Some(0), Some(0)),
            Page {
                page: 1,
                per_page: 1
            }
        );
        assert_eq!(
            q(Some(-5), Some(500)),
            Page {
                page: 1,
                per_page: 100
            }
        );
        assert_eq!(
            q(Some(3), Some(20)),
            Page {
                page: 3,
                per_page: 20
            }
        );
    }

    #[test]
    fn offset_skips_earlier_pages() {
        assert_eq!(q(Some(1), Some(20)).offset(), 0);
        assert_eq!(q(Some(3), Some(20)).offset(), 40);
        assert_eq!(q(Some(i64::MAX), Some(100)).offset(), i64::MAX);
    }
}
