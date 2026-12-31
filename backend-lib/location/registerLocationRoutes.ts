import type { Express } from 'express';
import type { Firestore } from 'firebase-admin/firestore';
import { handleLocationAutocomplete } from '../../api/location/autocomplete.js';
import { handleLocationConfig } from '../../api/location/config.js';
import { handleLocationExpressInterest } from '../../api/location/expressInterest.js';
import { handleLocationPlaceDetails } from '../../api/location/placeDetails.js';
import { handleLocationReverse } from '../../api/location/reverse.js';
import { handleLocationRoute, handleLocationRouteMatrix } from '../../api/location/route.js';
import { handleLocationSearch } from '../../api/location/search.js';
import { handleLocationServiceability } from '../../api/location/serviceability.js';
import { handleLocationUsage } from '../../api/location/usage.js';

export function registerLocationRoutes(app: Express, db?: Firestore): void {
  const prefix = '/api/location';

  app.get(`${prefix}/config`, (req, res) => {
    handleLocationConfig(req, res);
  });

  app.get(`${prefix}/autocomplete`, (req, res) => {
    void handleLocationAutocomplete(req, res);
  });

  app.get(`${prefix}/place-details`, (req, res) => {
    void handleLocationPlaceDetails(req, res);
  });

  app.get(`${prefix}/reverse`, (req, res) => {
    void handleLocationReverse(req, res);
  });

  app.get(`${prefix}/search`, (req, res) => {
    void handleLocationSearch(req, res);
  });

  app.post(`${prefix}/route`, (req, res) => {
    void handleLocationRoute(req, res);
  });

  app.post(`${prefix}/route-matrix`, (req, res) => {
    void handleLocationRouteMatrix(req, res);
  });

  app.post(`${prefix}/serviceability`, (req, res) => {
    void handleLocationServiceability(req, res, db);
  });

  app.post(`${prefix}/express-interest`, (req, res) => {
    void handleLocationExpressInterest(req, res, db);
  });

  app.get(`${prefix}/usage`, (req, res) => {
    void handleLocationUsage(req, res);
  });
}
