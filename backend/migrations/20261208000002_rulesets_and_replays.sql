-- #198 (rulesets + seeded placement) and #176 (replay snapshots).

-- The ruleset a match was played under (an engine preset id) and, for
-- seeded random placement, the seed. NULL seed = fixed placement.
ALTER TABLE matches ADD COLUMN ruleset VARCHAR(16) NOT NULL DEFAULT 'standard';
ALTER TABLE matches ALTER COLUMN ruleset DROP DEFAULT;
ALTER TABLE matches
    ADD CONSTRAINT matches_ruleset_known CHECK (ruleset IN ('nano', 'tiny', 'standard', 'big'));

-- A ruleset fixes the core size and step limit, so the row can't disagree
-- with itself (a replay reads both). Every existing row is standard.
ALTER TABLE matches ALTER COLUMN core_size DROP DEFAULT;
ALTER TABLE matches ALTER COLUMN max_steps DROP DEFAULT;
ALTER TABLE matches
    ADD CONSTRAINT matches_ruleset_dimensions CHECK (
        (ruleset, core_size, max_steps) IN (
            ('nano', 80, 800),
            ('tiny', 800, 8000),
            ('standard', 8000, 80000),
            ('big', 55440, 500000)
        )
    );

-- Seeds must survive a JS `number` (the browser replays from them), so they
-- are capped at 2^53 - 1.
ALTER TABLE matches ADD COLUMN placement_seed BIGINT
    CONSTRAINT matches_placement_seed_js_safe
    CHECK (placement_seed BETWEEN 0 AND 9007199254740991);

-- Rated matches are pinned to standard '94 with seeded random placement, so
-- a rating always means the same thing. NOT VALID: rows from before this
-- migration were rated under fixed placement and stay as they are; every
-- new or updated row is checked. Consequence: an UPDATE to one of those
-- legacy rated rows is refused. Match rows are immutable history and the
-- app never updates them; a manual fix-up would need to drop/re-add this.
ALTER TABLE matches
    ADD CONSTRAINT matches_rated_ruleset_pinned
    CHECK (NOT rated OR (ruleset = 'standard' AND placement_seed IS NOT NULL)) NOT VALID;

-- Per seat: where the warrior was loaded, and the exact source it ran.
-- The source is a snapshot taken when the match was played: warriors are
-- editable, and re-running today's source could replay a different battle
-- than the one that was recorded (#51's design decision).
ALTER TABLE match_participants ADD COLUMN start_position INT
    CONSTRAINT match_participants_start_nonneg CHECK (start_position >= 0);
ALTER TABLE match_participants ADD COLUMN warrior_source TEXT;

-- Every earlier match used fixed placement, so its positions are known
-- exactly. Its source was never snapshotted, and backfilling from today's
-- warriors could misreport history, so it stays NULL (no replay).
UPDATE match_participants p
SET start_position = CASE p.seat WHEN 0 THEN 0 ELSE m.core_size / 2 END
FROM matches m
WHERE m.id = p.match_id;

ALTER TABLE match_participants ALTER COLUMN start_position SET NOT NULL;
