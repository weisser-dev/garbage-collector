import type { ReactNode } from 'react';
import type { Verdict } from '@gc/shared';

function Icon({ children }: { children: ReactNode }) {
  return (
    <svg className="icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
      {children}
    </svg>
  );
}

export const CameraIcon = () => (
  <Icon>
    <path d="M4 8h3l2-3h6l2 3h3a1 1 0 0 1 1 1v9a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V9a1 1 0 0 1 1-1z" />
    <circle cx="12" cy="13" r="3.5" />
  </Icon>
);
export const PhotosIcon = () => (
  <Icon>
    <rect x="3" y="5" width="15" height="15" rx="2" />
    <path d="M7 2h12a2 2 0 0 1 2 2v12M3 16l4-4 5 5 2-2 4 4" />
  </Icon>
);
export const ListIcon = () => (
  <Icon>
    <path d="M3 12V4a1 1 0 0 1 1-1h8l9 9-9 9z" />
    <circle cx="7.5" cy="7.5" r="1" />
  </Icon>
);
export const SlidersIcon = () => (
  <Icon>
    <path d="M4 7h10M18 7h2M4 17h2M10 17h10" />
    <circle cx="16" cy="7" r="2" />
    <circle cx="8" cy="17" r="2" />
  </Icon>
);
export const BackIcon = () => (
  <Icon>
    <path d="M15 5l-7 7 7 7" />
  </Icon>
);
export const ExternalIcon = () => (
  <Icon>
    <path d="M14 4h6v6M20 4l-9 9M18 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h5" />
  </Icon>
);

export const PauseIcon = () => (
  <Icon>
    <path d="M9 6v12M15 6v12" />
  </Icon>
);
export const CheckIcon = () => (
  <Icon>
    <path d="M9 11l3 3 8-8M20 12v7a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V5a1 1 0 0 1 1-1h10" />
  </Icon>
);
export const PencilIcon = () => (
  <Icon>
    <path d="M4 20l4-1L19 8l-3-3L5 16zM14 7l3 3" />
  </Icon>
);

/** Each verdict has its own shape, so colour is never the only signal. */
export function VerdictIcon({ verdict }: { verdict: Verdict }) {
  return (
    <Icon>
      {verdict === 'green' && <path d="M5 12.5l4.5 4.5L19 7.5" />}
      {verdict === 'yellow' && <path d="M5 9c2.5-2 4.5-2 7 0s4.5 2 7 0M5 16c2.5-2 4.5-2 7 0s4.5 2 7 0" />}
      {verdict === 'red' && <path d="M6 6l12 12M18 6L6 18" />}
      {verdict === 'unknown' && <path d="M9 9a3 3 0 1 1 4.5 2.6c-1 .6-1.5 1.2-1.5 2.4M12 18h.01" />}
    </Icon>
  );
}
export const ImageIcon = () => (
  <Icon>
    <rect x="3" y="4" width="18" height="16" rx="2" />
    <circle cx="9" cy="10" r="1.6" />
    <path d="m4 18 5-5 4 4 3-3 4 4" />
  </Icon>
);
