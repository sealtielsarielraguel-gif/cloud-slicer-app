const darkWorkshopPalette = {
  text: '#e8f0ed',
  tint: '#35e6ad',
  background: '#101614',
  foreground: '#e8f0ed',
  card: '#19211e',
  cardForeground: '#e8f0ed',
  primary: '#35e6ad',
  primaryForeground: '#092019',
  secondary: '#232d29',
  secondaryForeground: '#dce8e3',
  muted: '#202925',
  mutedForeground: '#91a29a',
  accent: '#27352f',
  accentForeground: '#35e6ad',
  destructive: '#ff746b',
  destructiveForeground: '#1a100f',
  border: '#2b3933',
  input: '#2b3933',
  bg: '#101614',
  panel: '#19211e',
  raised: '#202925',
  line: '#2b3933',
  mint: '#35e6ad',
  orange: '#f0a45c',
  red: '#ff746b',
  placeholder: '#60716a',
  surfaceAccent: '#20372e',
  accentBorder: '#328467',
  valueMuted: '#65776e',
  track: '#34413b',
  trackActive: '#247b5d',
  switchOff: '#b9c4bf',
  primaryDisabled: '#286c53',
  footerMuted: '#5d6b64',
  securityMuted: '#68786f',
  warning: '#f0a45c',
};

// This product intentionally stays in its dark workshop palette in either
// device appearance mode: changing the system scheme must not invert controls.
const colors = {
  light: { ...darkWorkshopPalette },
  dark: { ...darkWorkshopPalette },
  radius: 14,
};

export default colors;
