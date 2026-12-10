import React from 'react';
import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import '@testing-library/jest-dom';
import GovPursuePanel from '../components/opportunities/GovPursuePanel';
import { renderWithProviders } from './testUtils';
import * as svc from '../services/govPursuitService';

const mockNavigate = jest.fn();
jest.mock('react-router-dom', () => ({
  ...jest.requireActual('react-router-dom'),
  useNavigate: () => mockNavigate,
}));

jest.mock('../services/api', () => ({ get: jest.fn(), post: jest.fn() }));
const api = require('../services/api');

const scBid = { id: 4242, type: 'gov_contract', source: 'sc_scbo', title: 'BI Modernization' };

beforeEach(() => {
  jest.clearAllMocks();
});

describe('GovPursuePanel', () => {
  it('renders nothing for non-admins and makes no request', () => {
    const { container } = renderWithProviders(<GovPursuePanel opportunity={scBid} isAdmin={false} />);
    expect(container.firstChild).toBeNull();
    expect(api.get).not.toHaveBeenCalled();
  });

  it.each([
    [{ ...scBid, type: 'ai_job' }],
    [{ ...scBid, source: 'usa_spending' }],
    [{ ...scBid, type: 'bonfire', source: 'bonfire' }],
    [null],
  ])('renders nothing for a row that is not a pursuable gov bid: %p', (opportunity) => {
    const { container } = renderWithProviders(<GovPursuePanel opportunity={opportunity} isAdmin />);
    expect(container.firstChild).toBeNull();
    expect(api.get).not.toHaveBeenCalled();
  });

  it('offers Pursue, names the portal, and opens the workspace after pursuing', async () => {
    api.get.mockResolvedValue({ data: { data: { bonfire_opportunity_id: null, pursuit_status: 'none' } } });
    api.post.mockResolvedValue({ data: { data: { bonfire_opportunity_id: 'uuid-1', pursuit_status: 'pursuing' } } });

    renderWithProviders(<GovPursuePanel opportunity={scBid} isAdmin />);
    expect(await screen.findByText(/South Carolina SCBO/)).toBeInTheDocument();

    await userEvent.click(screen.getByRole('button', { name: 'Pursue this bid' }));

    expect(api.post).toHaveBeenCalledWith('/bonfire/gov-bids/4242/pursue');
    await waitFor(() => expect(mockNavigate).toHaveBeenCalledWith('/admin/bonfire/uuid-1/submission-readiness'));
  });

  it('links straight to the workspace when the bid is already pursued', async () => {
    api.get.mockResolvedValue({ data: { data: { bonfire_opportunity_id: 'uuid-1', pursuit_status: 'pursuing' } } });
    renderWithProviders(<GovPursuePanel opportunity={scBid} isAdmin />);
    const link = await screen.findByRole('link', { name: 'Open pursuit workspace' });
    expect(link).toHaveAttribute('href', '/admin/bonfire/uuid-1/submission-readiness');
    expect(screen.queryByRole('button', { name: 'Pursue this bid' })).not.toBeInTheDocument();
  });

  it('shows the server error and stays on the page when pursue fails', async () => {
    api.get.mockResolvedValue({ data: { data: { bonfire_opportunity_id: null, pursuit_status: 'none' } } });
    api.post.mockRejectedValue({ response: { data: { message: 'Illegal transition: submitted -> pursuing' } } });
    renderWithProviders(<GovPursuePanel opportunity={scBid} isAdmin />);
    await userEvent.click(await screen.findByRole('button', { name: 'Pursue this bid' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Illegal transition');
    expect(mockNavigate).not.toHaveBeenCalled();
  });

  it('hides itself when the Bonfire engine is off (status call fails)', async () => {
    api.get.mockRejectedValue({ response: { status: 404 } });
    const { container } = renderWithProviders(<GovPursuePanel opportunity={scBid} isAdmin />);
    await waitFor(() => expect(api.get).toHaveBeenCalled());
    expect(container.firstChild).toBeNull();
  });
});

describe('govPursuitService', () => {
  it('labels portals and recognises pursuable rows', () => {
    expect(svc.portalLabel('sam_gov')).toBe('SAM.gov');
    expect(svc.portalLabel(undefined)).toBe('the issuing portal');
    expect(svc.isPursuable(scBid)).toBe(true);
    expect(svc.isPursuable({ ...scBid, source: 'usa_spending' })).toBe(false);
  });
});
