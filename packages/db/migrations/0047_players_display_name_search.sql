CREATE INDEX players_display_name_nocase ON players(display_name COLLATE NOCASE, id);
