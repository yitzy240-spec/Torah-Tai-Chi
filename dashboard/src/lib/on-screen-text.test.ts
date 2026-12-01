import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { defaultBurnOnScreenText, hookLikelyOverflowsFrame, onScreenStitchPayload } from './on-screen-text.ts';

describe('defaultBurnOnScreenText', () => {
  it('is off when hook and override are empty', () => {
    assert.equal(defaultBurnOnScreenText('', ''), false);
    assert.equal(defaultBurnOnScreenText('   ', '\n'), false);
  });

  it('is on when a hook line is set', () => {
    assert.equal(defaultBurnOnScreenText('Why did Lavan run?', ''), true);
  });

  it('is on when a caption override is set', () => {
    assert.equal(defaultBurnOnScreenText('', 'Lavan and Leah'), true);
  });
});

describe('onScreenStitchPayload', () => {
  it('mirrors the dashboard fields into stitch_settings.on_screen', () => {
    assert.deepEqual(
      onScreenStitchPayload({
        hookText: 'Why did Lavan run?',
        captionOverride: 'Lavan and Leah',
        enabled: true,
      }),
      {
        hook_text: 'Why did Lavan run?',
        caption_override: 'Lavan and Leah',
        enabled: true,
      },
    );
  });
});

describe('hookLikelyOverflowsFrame', () => {
  it('allows a short punchy hook', () => {
    assert.equal(hookLikelyOverflowsFrame('How did this happen?'), false);
    assert.equal(hookLikelyOverflowsFrame('Why did Lavan run?'), false);
  });

  it('lets the 55-character Vayeishev hook stay at full size', () => {
    assert.equal(
      hookLikelyOverflowsFrame(
        'They threw their own brother into a pit. Then sold him.',
      ),
      false,
    );
  });

  it('flags a hook longer than the full-size budget', () => {
    assert.equal(
      hookLikelyOverflowsFrame(
        'They threw their own brother into a pit. Then sold him. Over a coat.',
      ),
      true,
    );
  });
});

