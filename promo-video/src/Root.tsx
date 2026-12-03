import React from 'react';
import { Composition, Still } from 'remotion';
import {
  TOTAL_FRAMES,
  VIDEO_FPS,
  VIDEO_HEIGHT,
  VIDEO_WIDTH,
} from './design/tokens';
import { OrionPromo } from './OrionPromo';
import { PromoPoster } from './scenes/PromoPoster';

export const RemotionRoot: React.FC = () => {
  return (
    <>
      <Composition
        id="PromoZH"
        component={OrionPromo}
        defaultProps={{ locale: 'zh' as const }}
        durationInFrames={TOTAL_FRAMES}
        fps={VIDEO_FPS}
        width={VIDEO_WIDTH}
        height={VIDEO_HEIGHT}
      />
      <Composition
        id="PromoEN"
        component={OrionPromo}
        defaultProps={{ locale: 'en' as const }}
        durationInFrames={TOTAL_FRAMES}
        fps={VIDEO_FPS}
        width={VIDEO_WIDTH}
        height={VIDEO_HEIGHT}
      />
      <Still
        id="PosterZH"
        component={PromoPoster}
        defaultProps={{ locale: 'zh' as const }}
        width={1280}
        height={720}
      />
      <Still
        id="PosterEN"
        component={PromoPoster}
        defaultProps={{ locale: 'en' as const }}
        width={1280}
        height={720}
      />
    </>
  );
};
