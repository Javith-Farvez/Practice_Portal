import { Request, Response, NextFunction } from 'express';
import bcrypt from 'bcryptjs';
import jwt, { SignOptions } from 'jsonwebtoken';
import { z } from 'zod';
import { pool } from '../config/db';
import { ENV } from '../config/env';

// Validation Schemas
export const registerSchema = z.object({
  name: z.string().min(2, 'Name must be at least 2 characters long').max(100).optional(),
  fullName: z.string().min(2).max(100).optional(),
  email: z.string().trim().email('Please provide a valid email address'),
  password: z.string().min(6, 'Password must be at least 6 characters long'),
  role: z.enum(['STUDENT', 'ADMIN']).optional().default('STUDENT'),
}).refine(data => data.name || data.fullName, {
  message: 'Name is required',
  path: ['name'],
});

export const loginSchema = z.object({
  email: z.string().trim().email('Please provide a valid email address'),
  password: z.string().min(1, 'Password is required'),
});

interface UserRow {
  id: number;
  name: string;
  email: string;
  password_hash: string;
  role: 'STUDENT' | 'ADMIN';
  created_at: Date;
  updated_at: Date;
}

const respondDatabaseUnavailable = (res: Response, operation: string, err: any): void => {
  console.error(`[Auth] Database error during ${operation}:`, err?.code || '', err?.message || err);
  res.status(503).json({
    success: false,
    message: 'Authentication service is temporarily unavailable due to a database connection issue. Please try again later.',
    data: null,
  });
};

// Generate JWT Helper
const generateToken = (user: { id: number; name: string; email: string; role: 'STUDENT' | 'ADMIN' }): string => {
  const options: SignOptions = {
    expiresIn: ENV.JWT.EXPIRES_IN as any,
  };
  return jwt.sign(
    {
      id: user.id,
      name: user.name,
      email: user.email,
      role: user.role,
    },
    ENV.JWT.SECRET,
    options
  );
};

// POST /api/auth/register
export const register = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  try {
    const name = req.body.name || req.body.fullName;
    const { email, password } = req.body;
    const normalizedEmail = email.trim().toLowerCase();

    // Check if user already exists (case-insensitive to match legacy records safely)
    try {
      const existingResult = await pool.query<UserRow>(
        'SELECT id FROM users WHERE LOWER(TRIM(email)) = $1 LIMIT 1',
        [normalizedEmail]
      );

      if (existingResult.rows.length > 0) {
        res.status(409).json({
          success: false,
          message: 'An account with this email address already exists.',
          data: null,
        });
        return;
      }
    } catch (dbErr: any) {
      respondDatabaseUnavailable(res, 'register lookup', dbErr);
      return;
    }

    // Hash password using bcrypt (10 rounds)
    const salt = await bcrypt.genSalt(10);
    const passwordHash = await bcrypt.hash(password, salt);

    // Public registration strictly creates STUDENT accounts (prevents privilege escalation)
    const userRole: 'STUDENT' = 'STUDENT';
    let newUserId: number;

    // Insert user into PostgreSQL using parameterized query and RETURNING id
    try {
      const insertResult = await pool.query<{ id: number }>(
        'INSERT INTO users (name, email, password_hash, role) VALUES ($1, $2, $3, $4) RETURNING id',
        [name.trim(), normalizedEmail, passwordHash, userRole]
      );
      if (!insertResult.rows || !insertResult.rows[0]) {
        throw new Error('User insert did not return an ID.');
      }
      newUserId = insertResult.rows[0].id;
    } catch (insertErr: any) {
      if (insertErr.code === '23505' || insertErr.code === 'ER_DUP_ENTRY') {
        res.status(409).json({
          success: false,
          message: 'An account with this email address already exists.',
          data: null,
        });
        return;
      }
      respondDatabaseUnavailable(res, 'register insert', insertErr);
      return;
    }

    const userPayload = {
      id: newUserId,
      name: name.trim(),
      email: normalizedEmail,
      role: userRole,
    };

    const token = generateToken(userPayload);

    res.status(201).json({
      success: true,
      message: 'Account registered successfully.',
      data: {
        token,
        user: userPayload,
      },
    });
  } catch (error: any) {
    next(error);
  }
};

// POST /api/auth/login
export const login = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  try {
    const { email, password } = req.body;
    const normalizedEmail = email.trim().toLowerCase();

    let user: UserRow | undefined;

    // Query user by normalized email from PostgreSQL (case-insensitive fallback for existing rows)
    try {
      const result = await pool.query<UserRow>(
        `SELECT id, name, email, password_hash, role
         FROM users
         WHERE LOWER(TRIM(email)) = $1
         ORDER BY (email = $1) DESC
         LIMIT 1`,
        [normalizedEmail]
      );
      if (result.rows.length > 0) {
        user = result.rows[0];
      }
    } catch (dbErr: any) {
      respondDatabaseUnavailable(res, 'login', dbErr);
      return;
    }

    if (!user || !user.password_hash) {
      res.status(401).json({
        success: false,
        message: 'Invalid email or password.',
        data: null,
      });
      return;
    }

    // Verify password with bcrypt
    const isPasswordValid = await bcrypt.compare(password, user.password_hash);
    if (!isPasswordValid) {
      res.status(401).json({
        success: false,
        message: 'Invalid email or password.',
        data: null,
      });
      return;
    }

    const userPayload = {
      id: user.id,
      name: user.name,
      email: user.email,
      role: user.role,
    };

    const token = generateToken(userPayload);

    res.status(200).json({
      success: true,
      message: 'Login successful.',
      data: {
        token,
        user: userPayload,
      },
    });
  } catch (error) {
    next(error);
  }
};

// GET /api/auth/me
export const getMe = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  try {
    if (!req.user) {
      res.status(401).json({
        success: false,
        message: 'Unauthorized: No authenticated user session.',
        data: null,
      });
      return;
    }

    let user: UserRow | undefined;

    try {
      const result = await pool.query<UserRow>(
        'SELECT id, name, email, role, created_at, updated_at FROM users WHERE id = $1 LIMIT 1',
        [req.user.id]
      );
      if (result.rows.length > 0) {
        user = result.rows[0];
      }
    } catch (dbErr: any) {
      respondDatabaseUnavailable(res, 'getMe', dbErr);
      return;
    }

    if (!user) {
      res.status(404).json({
        success: false,
        message: 'User account not found.',
        data: null,
      });
      return;
    }

    res.status(200).json({
      success: true,
      message: 'User profile retrieved successfully.',
      data: {
        user: {
          id: user.id,
          name: user.name,
          email: user.email,
          role: user.role,
          created_at: user.created_at,
          updated_at: user.updated_at,
        },
      },
    });
  } catch (error) {
    next(error);
  }
};

// POST /api/auth/logout
export const logout = async (_req: Request, res: Response): Promise<void> => {
  res.status(200).json({
    success: true,
    message: 'Logged out successfully.',
    data: null,
  });
};
