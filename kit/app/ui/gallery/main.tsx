import '@fontsource-variable/manrope';
import '../src/theme/styles';
import '../src/app.css';
import '../src/devices/devices.css';
import './gallery.css';
import { createRoot } from 'react-dom/client';
import { DEFAULT_THEME } from '../src/theme/preference';
import { KitProvider } from '../src/kit/KitProvider';
import { MenuExample } from './MenuExample';
import { Gallery } from './Gallery';

document.documentElement.dataset.theme = DEFAULT_THEME;
const root = document.getElementById('root');
if (!root) throw new Error('Gallery root missing');
// Isolate the popup from native selectors when checking the packaged policy (#1330).
const menuOnly = new URLSearchParams(location.search).get("specimen") === "project.menu";
createRoot(root).render(<KitProvider>{menuOnly ? <MenuExample /> : <Gallery />}</KitProvider>);
