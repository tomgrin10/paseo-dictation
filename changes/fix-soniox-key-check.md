- **The Soniox key check no longer says a working key failed.** It sent an empty stream, Soniox answered "No audio
  received.", and the check showed that as an error. It now sends a moment of silence, and only an answer saying the
  key is wrong (401/403) counts as a bad key; account trouble (billing, rate limit) and Soniox outages keep the key and
  show Soniox's words.
