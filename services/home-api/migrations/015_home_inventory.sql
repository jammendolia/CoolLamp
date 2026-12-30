-- Owner-only app metadata. This inventory does not establish lamp access.
CREATE TABLE home_inventory (
  home_id opaque_id PRIMARY KEY REFERENCES homes(id) ON DELETE CASCADE,
  revision integer NOT NULL CHECK (revision > 0),
  snapshot jsonb NOT NULL CHECK (
    jsonb_typeof(snapshot) = 'object' AND octet_length(snapshot::text) <= 65536
  )
);
