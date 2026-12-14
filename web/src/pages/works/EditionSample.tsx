import { useState } from 'react';
import type { Edition } from '../../api/edition';
import type { PresentationDrawerProps } from './exportTypes';

type Page = Edition['pages'][number];
type Size = { width: number; height: number };
const framesFor = (page: Page, count: number) =>
  page.partials?.find((p) => p.frames.length === count)?.frames ?? page.frames;

/** Match the renderer's per-page vote, including its area tie-breaker on a short last page. */
function landscapeFirstPage(edition: Edition, sizes: (Size | undefined)[]) {
  const landscape = edition.landscape_pages?.[0];
  if (!landscape || !sizes[0]) return false;
  if (edition.orientation !== 'page') return sizes[0].width > sizes[0].height;
  if (!sizes.every((s): s is Size => !!s)) return false;
  const vote = sizes.reduce((sum, s) => sum + Math.sign(s.width - s.height), 0);
  if (vote) return vote > 0;
  const area = (page: Page) => {
    const frames = framesFor(page, sizes.length);
    return sizes.reduce((sum, { width, height }, i) => {
      const frame = frames[i];
      if (frame.fit === 'cover') return sum + frame.width * frame.height;
      const scale = Math.min(frame.width / width, frame.height / height);
      return sum + Math.max(1, Math.round(width * scale)) * Math.max(1, Math.round(height * scale));
    }, 0);
  };
  return area(landscape) > area(edition.pages[0]);
}

/** The same first page, image boxes, rules and caption bands as the print renderer. */
export function EditionSample({
  edition,
  images = [],
  title,
  episodeTitle,
}: Pick<PresentationDrawerProps, 'images' | 'title'> & { edition: Edition; episodeTitle: string }) {
  const [sizes, setSizes] = useState<Record<string, Size>>({});
  const horizontal = landscapeFirstPage(
    edition,
    images.slice(0, edition.pages[0].frames.length).map((image) => sizes[image.thumb]),
  );
  const page = horizontal ? edition.landscape_pages![0] : edition.pages[0];
  const width = horizontal ? edition.height : edition.width;
  const height = horizontal ? edition.width : edition.height;
  const frames = framesFor(page, images.length);
  const fitWidth = width / height > 4 / 5;
  return (
    <span className="edition-sample" aria-hidden="true">
      <span
        className="edition-sheet"
        style={{
          backgroundColor: page.paper ?? edition.paper,
          aspectRatio: `${width} / ${height}`,
          width: fitWidth ? '100%' : undefined,
          height: fitWidth ? undefined : '100%',
        }}
      >
        {frames.map((frame, i) => (
          <span
            key={i}
            style={{
              left: `${(frame.x / width) * 100}%`,
              top: `${(frame.y / height) * 100}%`,
              width: `${(frame.width / width) * 100}%`,
              height: `${(frame.height / height) * 100}%`,
            }}
          >
            {images[i] ? (
              <img
                alt=""
                loading="lazy"
                decoding="async"
                src={images[i].thumb}
                onLoad={
                  edition.landscape_pages?.length && (i === 0 || edition.orientation === 'page')
                    ? (event) => {
                        const { naturalWidth: width, naturalHeight: height } = event.currentTarget;
                        if (width && height)
                          setSizes((all) => ({ ...all, [images[i].thumb]: { width, height } }));
                      }
                    : undefined
                }
                style={{
                  objectFit: frame.fit,
                  objectPosition: `${frame.focal_x}% ${frame.focal_y}%`,
                }}
              />
            ) : null}
          </span>
        ))}
        <svg viewBox={`0 0 ${width} ${height}`}>
          {page.lines.map((line, index) => (
            <line
              key={index}
              x1={line.x1}
              y1={line.y1}
              x2={line.x2}
              y2={line.y2}
              stroke={line.color}
              strokeWidth={line.width}
            />
          ))}
          {page.labels.map((label, index) => {
            const text =
              label.field === 'number'
                ? '1'.padStart(label.digits, '0')
                : label.field === 'title'
                  ? title
                  : episodeTitle.trim() === title.trim()
                    ? ''
                    : episodeTitle;
            return (
              <svg key={index} x={label.x} y={label.y} width={label.width} height={label.height}>
                <text
                  x={label.align === 'left' ? 0 : label.align === 'right' ? '100%' : '50%'}
                  y="50%"
                  dominantBaseline="central"
                  textAnchor={
                    label.align === 'left' ? 'start' : label.align === 'right' ? 'end' : 'middle'
                  }
                  fontSize={label.size}
                  fontWeight={label.font === 'bold' ? 700 : 400}
                  fontFamily={label.font === 'serif' ? 'serif' : 'sans-serif'}
                  fill={label.color}
                >
                  {text}
                </text>
              </svg>
            );
          })}
        </svg>
      </span>
    </span>
  );
}
