import React from 'react';
import ReactDOM from 'react-dom/client';
import { BrowserRouter } from 'react-router-dom';
import './index.css';
import './kova-house-preview.css';
import KovaHouseStorefront from './pages/KovaHouseStorefront';

document.body.classList.add('kova-house-preview');
const root = document.getElementById('kova-house-root');
if (!root) throw new Error('Kova House preview root element is missing');

ReactDOM.createRoot(root).render(
  <React.StrictMode>
    <BrowserRouter>
      <KovaHouseStorefront />
    </BrowserRouter>
  </React.StrictMode>,
);
