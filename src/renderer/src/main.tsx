import { createRoot } from 'react-dom/client'
import { App } from './App'
import { httpBridge } from './api'
import './index.css'

window.api ??= httpBridge() // opened in a browser, not the Electron window

createRoot(document.getElementById('root')!).render(<App />)
