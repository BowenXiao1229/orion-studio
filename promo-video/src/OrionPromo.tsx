import React from 'react';
import { AbsoluteFill, Audio, Sequence, staticFile } from 'remotion';
import { COLORS, TIMELINE } from './design/tokens';
import type { Locale } from './i18n';
import { Act1Problem } from './scenes/Act1Problem';
import { Act2Reveal } from './scenes/Act2Reveal';
import { Act3MacroCanvas } from './scenes/Act3MacroCanvas';
import { Act4Closure } from './scenes/Act4Closure';
import { Act5Outro } from './scenes/Act5Outro';

export interface OrionPromoProps {
  locale?: Locale;
}

export const OrionPromo: React.FC<OrionPromoProps> = ({ locale = 'zh' }) => {
  return (
    <AbsoluteFill style={{ backgroundColor: COLORS.canvasWarm }}>
      <Audio src={staticFile('audio/orion-promo-33s.wav')} />

      <Sequence
        name="Act1-Problem"
        from={TIMELINE.act1.start}
        durationInFrames={TIMELINE.act1.duration}
      >
        <Act1Problem locale={locale} />
      </Sequence>

      <Sequence
        name="Act2-Reveal"
        from={TIMELINE.act2.start}
        durationInFrames={TIMELINE.act2.duration}
      >
        <Act2Reveal locale={locale} />
      </Sequence>

      <Sequence
        name="Act3-MacroCanvas"
        from={TIMELINE.act3.start}
        durationInFrames={TIMELINE.act3.duration}
      >
        <Act3MacroCanvas locale={locale} />
      </Sequence>

      <Sequence
        name="Act4-Closure"
        from={TIMELINE.act4.start}
        durationInFrames={TIMELINE.act4.duration}
      >
        <Act4Closure locale={locale} />
      </Sequence>

      <Sequence
        name="Act5-Outro"
        from={TIMELINE.act5.start}
        durationInFrames={TIMELINE.act5.duration}
      >
        <Act5Outro locale={locale} />
      </Sequence>
    </AbsoluteFill>
  );
};

export default OrionPromo;
