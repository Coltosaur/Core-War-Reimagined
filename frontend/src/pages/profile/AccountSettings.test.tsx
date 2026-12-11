import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MockedFunction } from 'vitest';
import { render, screen, waitFor, cleanup } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import AccountSettings from './AccountSettings';
import * as accountApi from '../../api/account';
import * as useAuthModule from '../../api/useAuth';
import { ApiError } from '../../api/client';
import { authState } from '../../test/helpers/mockAuth';

vi.mock('../../api/account');
vi.mock('../../api/useAuth');

const mockUseAuth = vi.mocked(useAuthModule.useAuth);
const mockGetAccount = accountApi.getAccount as MockedFunction<typeof accountApi.getAccount>;
const mockChangePassword = accountApi.changePassword as MockedFunction<
  typeof accountApi.changePassword
>;

const logoutSpy = vi.fn();

beforeEach(() => {
  mockUseAuth.mockReturnValue(
    authState({ user: { user_id: 'u1', username: 'vale' }, logout: logoutSpy }),
  );
  mockGetAccount.mockResolvedValue({ email: 'vale@example.com', ai_enabled: false });
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('<AccountSettings /> change-password form', () => {
  it('disables submit while the new password fails the checklist', async () => {
    const user = userEvent.setup();
    render(<AccountSettings />);
    await waitFor(() => {
      expect(screen.getByTestId('account-email')).toHaveTextContent('vale@example.com');
    });

    await user.type(screen.getByLabelText(/current password/i), 'anything');
    await user.type(screen.getByLabelText(/new password/i), 'short');

    const submit = screen.getByRole('button', { name: /change password/i });
    expect(submit).toBeDisabled();
  });

  it('sends the request and clears fields on success', async () => {
    mockChangePassword.mockResolvedValue(undefined);
    const user = userEvent.setup();
    render(<AccountSettings />);
    await waitFor(() =>
      expect(screen.getByTestId('account-email')).toHaveTextContent('vale@example.com'),
    );

    const current = screen.getByLabelText(/current password/i) as HTMLInputElement;
    const next = screen.getByLabelText(/new password/i) as HTMLInputElement;
    await user.type(current, 'password1234');
    await user.type(next, 'brand-new-password');

    await user.click(screen.getByRole('button', { name: /change password/i }));

    await waitFor(() => {
      expect(mockChangePassword).toHaveBeenCalledWith({
        current_password: 'password1234',
        new_password: 'brand-new-password',
      });
    });
    await waitFor(() => {
      expect(screen.getByText(/password updated/i)).toBeInTheDocument();
    });
    expect(current.value).toBe('');
    expect(next.value).toBe('');
  });

  it('surfaces a 401 as "current password is incorrect"', async () => {
    mockChangePassword.mockRejectedValue(new ApiError(401, 'Current password is incorrect'));
    const user = userEvent.setup();
    render(<AccountSettings />);
    await waitFor(() =>
      expect(screen.getByTestId('account-email')).toHaveTextContent('vale@example.com'),
    );

    await user.type(screen.getByLabelText(/current password/i), 'wrong-one');
    await user.type(screen.getByLabelText(/new password/i), 'brand-new-password');
    await user.click(screen.getByRole('button', { name: /change password/i }));

    await waitFor(() => {
      expect(screen.getByText(/current password is incorrect/i)).toBeInTheDocument();
    });
  });

  it('surfaces a 429 with a friendly rate-limit message', async () => {
    mockChangePassword.mockRejectedValue(new ApiError(429, 'Too Many Requests'));
    const user = userEvent.setup();
    render(<AccountSettings />);
    await waitFor(() =>
      expect(screen.getByTestId('account-email')).toHaveTextContent('vale@example.com'),
    );

    await user.type(screen.getByLabelText(/current password/i), 'password1234');
    await user.type(screen.getByLabelText(/new password/i), 'brand-new-password');
    await user.click(screen.getByRole('button', { name: /change password/i }));

    await waitFor(() => {
      expect(screen.getByText(/too many attempts/i)).toBeInTheDocument();
    });
  });

  it('renders coming-soon tiles for change-email and delete-account', async () => {
    render(<AccountSettings />);
    await waitFor(() =>
      expect(screen.getByTestId('account-email')).toHaveTextContent('vale@example.com'),
    );

    expect(screen.getByText(/change email/i)).toBeInTheDocument();
    expect(screen.getByText(/delete account/i)).toBeInTheDocument();
  });

  it('renders "Not set" when the account has no email on file', async () => {
    mockGetAccount.mockResolvedValue({ email: null, ai_enabled: false });
    render(<AccountSettings />);
    await waitFor(() => {
      expect(screen.getByTestId('account-email')).toHaveTextContent(/not set/i);
    });
  });

  it('logout button calls the auth context logout', async () => {
    const user = userEvent.setup();
    render(<AccountSettings />);
    await waitFor(() =>
      expect(screen.getByTestId('account-email')).toHaveTextContent('vale@example.com'),
    );

    await user.click(screen.getByRole('button', { name: /log out/i }));
    expect(logoutSpy).toHaveBeenCalled();
  });
});

describe('<AccountSettings /> AI section (#201)', () => {
  beforeEach(() => {
    sessionStorage.clear();
    localStorage.clear();
  });

  it('is absent unless the account has AI enabled', async () => {
    render(<AccountSettings />);
    await waitFor(() =>
      expect(screen.getByTestId('account-email')).toHaveTextContent('vale@example.com'),
    );
    expect(screen.queryByRole('heading', { name: 'AI' })).toBeNull();
    expect(screen.queryByLabelText(/anthropic api key/i)).toBeNull();
  });

  it('saves the key in this browser only, then offers to forget it', async () => {
    mockGetAccount.mockResolvedValue({ email: 'vale@example.com', ai_enabled: true });
    const user = userEvent.setup();
    render(
      <MemoryRouter>
        <AccountSettings />
      </MemoryRouter>,
    );
    const input = await screen.findByLabelText('Anthropic API key');
    await user.type(input, 'sk-ant-api03-secretsecret');
    await user.click(screen.getByRole('button', { name: 'Save key' }));

    expect(JSON.parse(sessionStorage.getItem('corewar.anthropicApiKey')!)).toEqual({
      owner: 'u1',
      key: 'sk-ant-api03-secretsecret',
    });
    expect(localStorage.getItem('corewar.anthropicApiKey')).toBeNull();
    expect(screen.getByText('sk-ant-…cret')).toBeInTheDocument();
    expect(screen.queryByDisplayValue(/secret/)).toBeNull();
    // Saving the key made no request to our API beyond loading the account.
    expect(mockChangePassword).not.toHaveBeenCalled();

    await user.click(screen.getByRole('button', { name: 'Forget key' }));
    expect(sessionStorage.getItem('corewar.anthropicApiKey')).toBeNull();
    expect(screen.getByLabelText('Anthropic API key')).toBeInTheDocument();
  });
});
