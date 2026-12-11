import type { Preset } from './tokens'

/** Colour-only themes that ship with the plugin: each has a dark and a light palette and follows the app's mode. */
export const PRESETS: Preset[] = [
  {
    id: 'nord',
    name: 'Nord',
    description: 'Cool arctic blues',
    dark: {
      primary: '#88c0d0', onPrimary: '#2e3440', tertiary: '#b48ead', error: '#d08770',
      surface: '#2e3440', lowest: '#272c36', low: '#333946', container: '#3b4252', high: '#434c5e', highest: '#4c566a',
      text: '#eceff4', subtext: '#d8dee9', outline: '#8a96ad',
    },
    light: {
      primary: '#3f6a94', onPrimary: '#eceff4', tertiary: '#8f6c89', error: '#a54a53',
      surface: '#eceff4', lowest: '#f8f9fb', low: '#e8ecf2', container: '#e5e9f0', high: '#dde2eb', highest: '#d3d9e4',
      text: '#2e3440', subtext: '#4c566a', outline: '#6d7a92',
    },
  },
  {
    id: 'gruvbox',
    name: 'Gruvbox',
    description: 'Warm retro browns',
    dark: {
      primary: '#fabd2f', onPrimary: '#282828', tertiary: '#8ec07c', error: '#fb4934',
      surface: '#282828', lowest: '#1d2021', low: '#32302f', container: '#3c3836', high: '#504945', highest: '#665c54',
      text: '#ebdbb2', subtext: '#d5c4a1', outline: '#928374',
    },
    light: {
      primary: '#af3a03', onPrimary: '#fbf1c7', tertiary: '#427b58', error: '#9d0006',
      surface: '#fbf1c7', lowest: '#fffbe0', low: '#f2e5bc', container: '#ebdbb2', high: '#e2d0a4', highest: '#d5c4a1',
      text: '#3c3836', subtext: '#504945', outline: '#7c6f64',
    },
  },
  {
    id: 'catppuccin',
    name: 'Catppuccin',
    description: 'Soft pastels (Mocha and Latte)',
    dark: {
      primary: '#cba6f7', onPrimary: '#1e1e2e', tertiary: '#f5c2e7', error: '#f38ba8',
      surface: '#1e1e2e', lowest: '#181825', low: '#242436', container: '#313244', high: '#3b3c50', highest: '#45475a',
      text: '#cdd6f4', subtext: '#bac2de', outline: '#7f849c',
    },
    light: {
      primary: '#8839ef', onPrimary: '#eff1f5', tertiary: '#b5478f', error: '#d20f39',
      surface: '#eff1f5', lowest: '#f8f9fb', low: '#e6e9ef', container: '#dce0e8', high: '#d3d7e0', highest: '#ccd0da',
      text: '#4c4f69', subtext: '#5c5f77', outline: '#7c7f93',
    },
  },
  {
    id: 'solarized',
    name: 'Solarized',
    description: 'Teal and cream, low contrast',
    dark: {
      primary: '#2aa198', onPrimary: '#002b36', tertiary: '#b58900', error: '#dc322f',
      surface: '#002b36', lowest: '#00212b', low: '#04313d', container: '#073642', high: '#0f4150', highest: '#1a4d5c',
      text: '#eee8d5', subtext: '#93a1a1', outline: '#657b83',
    },
    light: {
      primary: '#1a6fa8', onPrimary: '#fdf6e3', tertiary: '#8a6900', error: '#c1272d',
      surface: '#fdf6e3', lowest: '#fffcf2', low: '#f5eeda', container: '#eee8d5', high: '#e6dfca', highest: '#dcd5c0',
      text: '#073642', subtext: '#586e75', outline: '#7a8a8c',
    },
  },
]
