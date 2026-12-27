import React from 'react';
import ReactDOM from 'react-dom/client';
import './index.css';
import KovaHouseStorefront from './pages/KovaHouseStorefront';

const root = document.getElementById('kova-house-root');
if (!root) throw new Error('Kova House preview root element is missing');

ReactDOM.createRoot(root).render(
  <React.StrictMode>
    <KovaHouseStorefront />
  </React.StrictMode>,
);
