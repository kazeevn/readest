# X-Ray and multi-voice casting for the next EPUB

Use the same EPUB on the laptop and Pixel. Record Readest’s `bookHash` from
`~/.local/share/com.bilingify.readest/Readest/Books/<bookHash>/`. A different
edition can change character locations, paragraph keys and dialogue boundaries.

## 1. Build X-Ray once

- Open **Notebook → X-Ray**. If the tab is missing, check AI service availability.
  For a full-book cast, switch off **Spoiler-Free** until you’ve added the characters.
  Choose **Update X-Ray** to use the configured AI service, or import an offline index.
- For an offline index, process [passages](../apps/readest-app/src/services/xray/bookText.ts)
  in reading order. Save `{bookHash, batches}`. Each batch uses the last passage’s
  `position` and `endCfi = last.cfiAt(last.text.length)`, plus `data` containing
  entities, relationships and events. Anchor verbatim quotes with
  `passage.cfiAt(startOffset)`. Both position and end CFI must increase.
- Validate with [parseXRayFile](../apps/readest-app/src/services/xray/import.ts).
  Choose **Import** on an empty tab or **More actions → Import X-Ray** on an existing
  index. Test a quote link near each end of the book.
  Replacing an index affects devices syncing Book Data.

## 2. Tag dialogue before auditioning voices

1. Open **Read Aloud → Select Voice → Multi-role Narration → Add Characters from X-Ray**.
   Keep one stable ID per speaker. Merge confirmed aliases, nicknames and inflections
   such as Иван, Ванька and Ивана. Leave ambiguous names unresolved.
2. Run **Find Speakers in This Chapter** on a dialogue-heavy chapter, then
   **Find Speakers in the Book**. Both send passages to the selected AI service.
   Check alternating lines, interrupted speech,
   unnamed speakers and group replies. Give recurring unnamed speakers descriptive roles.
3. For bulk work, share the same role list across chapter batches. Use Readest’s
   [readDialogue, paragraphKey and whoSpeaks](../apps/readest-app/src/services/tts/roleVoices.ts)
   on the exact reader text. Use spine section indices, preserve nonbreaking spaces
   and keep one ID or `null` per detected quote. Manual picks override name matches,
   which override inferred tags. Review unresolved dialogue in context.

## 3. Cast and listen

Prioritize frequent speakers and characters who share scenes. Match age, temperament
and delivery. Compare the same line blind, starting with an unprompted reference.
Retest on a second line. Speech recognition can catch missing words, but listen for
accent, rhythm and prompt leakage. With CosyVoice, keep global instructions blank.
Save experimental prompts and effects separately in `directions.json`.

## 4. Apply and verify

- Save a per-edition snapshot `{bookHash, ttsRoles, speakers}`. For a bulk update,
  close desktop Readest, back up `config.json` and `speakers.json`, then verify the hash.
  Merge `ttsRoles` into `config.json → viewSettings.ttsRoles` with a newer
  `ttsRoles.updatedAt`. Merge only the [speakers map](../apps/readest-app/src/services/tts/speakerStore.ts)
  into `speakers.json`. Timestamp new answers in `foundAt`. Preserve manual picks,
  sync history, notes and reading position.
- Reopen the book and let progress sync carry roles and Book Data carry X-Ray and
  dialogue tags. Resume on the Pixel and compare names and voices with the snapshot.
  If a newly installed voice shows **Default**, stop and restart Read Aloud.

Local example from *Былины сего времени* — `~/Documents/Byliny-v3/` contains the
combined snapshot (`speakers.json`), directions, WAVs and offline comparison player.
