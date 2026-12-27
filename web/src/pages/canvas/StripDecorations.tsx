import { useMemo } from 'react';
import { Text } from 'react-konva';
import type { Strip } from '../../api/types';
import { colorAt, isDark, type Band } from './backdrop';
import { FAMILY, FONT } from './letterFit';
import {
  END_MARK,
  END_SPACE,
  stripTitle,
  TITLE_SIZE,
  TITLE_SPACE,
  titleLines,
} from './titleLayout';

export function StripDecorations(props: {
  strip: Strip;
  bands: Band[];
  seriesTitle: string;
  episodeTitle: string;
  start: number;
  end: number;
}) {
  const { strip, bands, start, end } = props;
  const title = stripTitle(strip, props.seriesTitle, props.episodeTitle);
  const { lines, size } = useMemo(() => {
    if (!title) return { lines: [], size: TITLE_SIZE };
    const ctx = document.createElement('canvas').getContext('2d')!;
    ctx.font = `bold ${TITLE_SIZE}px ${FAMILY}`;
    return titleLines(title, strip.width, (s) => ctx.measureText(s).width);
  }, [title, strip.width]);
  if (strip.rasterized) return null;
  const stride = size + Math.round(size / 5);
  const top = (TITLE_SPACE - (lines.length - 1) * stride - size) / 2;
  const dark = (y: number) => isDark(colorAt(bands, y, strip.background));
  const endY = strip.height - END_SPACE / 2;
  const common = {
    width: strip.width,
    align: 'center',
    fontFamily: FAMILY,
    listening: false,
    wrap: 'none',
  };
  return (
    <>
      {start < TITLE_SPACE &&
        lines.map((line, index) => (
          <Text
            key={index}
            {...common}
            text={line}
            fontStyle="bold"
            fontSize={size}
            fill={dark(top - size / 4) ? '#fff' : '#000'}
            y={top + index * stride}
          />
        ))}
      {start < endY + FONT.text && end > endY - FONT.text ? (
        <Text
          {...common}
          text={END_MARK}
          fontSize={FONT.text}
          y={endY - FONT.text / 2}
          fill={dark(endY - FONT.text / 2) ? '#c8c8c8' : '#5a5a5a'}
        />
      ) : null}
    </>
  );
}
