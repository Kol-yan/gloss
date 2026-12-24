-- Languages writing checks cover besides English, as comma-separated codes.
ALTER TABLE learners ADD COLUMN check_languages TEXT NOT NULL DEFAULT '';
