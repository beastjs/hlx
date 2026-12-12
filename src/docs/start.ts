import { createRoot } from 'octane'
import Docs from './Docs.btsx'
import { preferredTheme } from '../lib/dashboard'
import './style.css'

document.documentElement.dataset.theme = preferredTheme()
createRoot(document.getElementById('app')!).render(Docs, {})
