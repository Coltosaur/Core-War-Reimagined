-- #121: model players as numbered seats instead of hardcoded red/blue.
--
-- Before: one column per player (red_* / blue_*) and a result string that
-- named a colour ('red_win' / 'blue_win'). After: an ordered list of seats in
-- match_participants, and the result as an outcome plus the winning seat.
-- Existing rows are backfilled red -> seat 0, blue -> seat 1.

-- `rated` is copied onto each participant through a composite foreign key
-- (kept in step by ON UPDATE CASCADE) so the "self-matches are never rated"
-- rule from #145 stays declarative: the partial unique index below makes it
-- impossible for one user to hold two seats in a rated match.
ALTER TABLE matches ADD CONSTRAINT matches_id_rated_key UNIQUE (id, rated);

CREATE TABLE match_participants (
    match_id      UUID     NOT NULL,
    seat          SMALLINT NOT NULL CHECK (seat >= 0),
    -- RESTRICT, not CASCADE: removing one player's seat would leave matches
    -- with fewer seats than were played (or none). Nothing deletes users
    -- today; whoever adds account deletion must decide what happens to
    -- that user's match history explicitly.
    user_id       UUID     NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
    -- Deleting a warrior no longer erases the matches it played (it used to
    -- cascade the whole match row away, silently rewriting both players'
    -- W/L/T while their Elo kept the result). The seat stays; the link goes.
    warrior_id    UUID              REFERENCES warriors(id) ON DELETE SET NULL,
    rated         BOOLEAN  NOT NULL,
    -- Elo before/after this match; NULL for unrated matches.
    rating_before INT,
    rating_after  INT,
    PRIMARY KEY (match_id, seat),
    FOREIGN KEY (match_id, rated) REFERENCES matches(id, rated)
        ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT match_participants_rating_pair
        CHECK ((rating_before IS NULL) = (rating_after IS NULL)),
    CONSTRAINT match_participants_unrated_no_rating
        CHECK (rated OR rating_before IS NULL)
);

CREATE UNIQUE INDEX match_participants_rated_user_once
    ON match_participants (match_id, user_id) WHERE rated;
CREATE INDEX idx_match_participants_user ON match_participants (user_id);

-- Backfill. Ratings weren't persisted per match before, so they stay NULL.
INSERT INTO match_participants (match_id, seat, user_id, warrior_id, rated)
SELECT id, 0, red_user_id, red_warrior_id, rated FROM matches
UNION ALL
SELECT id, 1, blue_user_id, blue_warrior_id, rated FROM matches;

ALTER TABLE matches ADD COLUMN outcome VARCHAR(16);
ALTER TABLE matches ADD COLUMN winner_seat SMALLINT;

UPDATE matches SET
    outcome = CASE WHEN result IN ('red_win', 'blue_win') THEN 'win' ELSE result END,
    winner_seat = CASE result WHEN 'red_win' THEN 0 WHEN 'blue_win' THEN 1 END;

ALTER TABLE matches ALTER COLUMN outcome SET NOT NULL;
ALTER TABLE matches
    ADD CONSTRAINT matches_outcome_valid CHECK (outcome IN ('win', 'tie', 'all_dead')),
    ADD CONSTRAINT matches_winner_iff_win CHECK ((outcome = 'win') = (winner_seat IS NOT NULL)),
    ADD CONSTRAINT matches_winner_seat_nonneg CHECK (winner_seat >= 0);

-- The self-match rule now lives on match_participants (index above).
ALTER TABLE matches DROP CONSTRAINT matches_self_match_unrated;
DROP INDEX idx_matches_red_user;
DROP INDEX idx_matches_blue_user;
ALTER TABLE matches
    DROP COLUMN red_warrior_id,
    DROP COLUMN blue_warrior_id,
    DROP COLUMN red_user_id,
    DROP COLUMN blue_user_id,
    DROP COLUMN result;
